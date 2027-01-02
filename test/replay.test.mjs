// scripts/replay.mjs: a version of the reviewer on a given change, with nothing posted. No network, key or model:
// a stand-in loaded before the guard answers for the provider. The reviewer is this checkout's own commit.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { hider, main, used } from "../scripts/replay.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "replay.mjs");
const GUARD = path.join(ROOT, "scripts", "replay-guard.mjs");
const KEY = ["stand", "in", "key", "0123456789"].join("-");
// In a --base-url, where a gateway's token could be.
const MARKER = ["path", "marker%2B", "7"].join("-");

// A folder for one test, with a project in it: two commits, the second changes app.js.
function setup(t, more = () => {}) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "replay-test-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "project");
  mkdirSync(repo);
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(path.join(repo, "app.js"), "one();\n");
  mkdirSync(path.join(repo, ".claude"));
  writeFileSync(path.join(repo, ".claude", "settings.json"), "{}\n");
  git("add", "-A");
  git("commit", "-qm", "one");
  const base = git("rev-parse", "HEAD");
  writeFileSync(path.join(repo, "app.js"), "one();\ntwo();\n");
  more(repo);
  git("add", "-A");
  git("commit", "-qm", "two");
  return { dir, repo, git, base, head: git("rev-parse", "HEAD"), out: path.join(dir, "out") };
}

const args = (s, ...more) => ["--reviewer", "HEAD", "--repo", s.repo, "--base", s.base, "--head", s.head, "--out", s.out, ...more];

// The provider's stand-in: `turns` is the source of a list of functions, one per request, each returning a Response.
function standIn(s, turns, name = "stand-in.mjs") {
  const file = path.join(s.dir, name);
  writeFileSync(
    file,
    `import { appendFileSync } from "node:fs";
const real = globalThis.fetch;
let n = 0;
const answer = (content, usage) => new Response(JSON.stringify({ model: "stand-in-1", content, stop_reason: content.some((c) => c.type === "tool_use") ? "tool_use" : "end_turn", ...(usage ? { usage } : {}) }));
const call = (name, input) => ({ type: "tool_use", id: "c" + Math.random(), name, input });
const text = { type: "text", text: "done" };
const never = () => new Promise(() => setInterval(() => {}, 1000));
const turns = ${turns};
globalThis.fetch = (url, init) => {
  if (!/^https:\\/\\/(api\\.anthropic\\.com|gateway\\.example)\\//.test(String(url))) return real(url, init);
  appendFileSync(${JSON.stringify(path.join(s.dir, "asked.ndjson"))}, JSON.stringify({ url: String(url), body: JSON.parse(init.body), env: process.env }) + "\\n");
  return turns[n++]();
};
`
  );
  return file;
}
const asked = (s) => {
  const f = path.join(s.dir, "asked.ndjson");
  return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
};

const USAGE = "{ input_tokens: 100, cache_read_input_tokens: 20, cache_creation_input_tokens: 0, output_tokens: 7, cache_creation: { ephemeral_5m_input_tokens: 3 }, service_tier: 'standard' }";
const ONE_COMMENT = `[
  async () => answer([call("create_inline_comment", { path: "app.js", line: 2, body: "a comment" }), call("create_inline_comment", { path: "app.js", line: 1, body: "off the change" })], ${USAGE}),
  async () => answer([text], ${USAGE}),
]`;

async function replay(s, argv, o = {}) {
  const lines = [];
  const code = await main(argv, { env: { REVIEW_API_KEY: KEY }, log: (l) => lines.push(l), ...o });
  const file = path.join(s.out, "replay.json");
  return { code, text: lines.join("\n"), lines, record: existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null };
}

const filesUnder = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath ?? e.path, e.name));

test("a paid run keeps the comments here, with the tokens the provider reported", async (t) => {
  const s = setup(t);
  const r = await replay(s, args(s, "--pay"), { preload: [standIn(s, ONE_COMMENT)] });
  assert.equal(r.code, 0, r.text);
  const [run] = r.record.runs;
  assert.equal(run.status, "finished");
  assert.deepEqual(run.comments, [{ path: "app.js", line: 2, body: "a comment" }]);
  assert.deepEqual(JSON.parse(readFileSync(path.join(s.out, "run-1", "comments.json"), "utf8")), run.comments);
  assert.equal(run.rejected.offDiff, 1);
  assert.deepEqual(run.models, ["stand-in-1"]);
  assert.equal(r.record.provider, "anthropic");
  const { reported, ...tokens } = run.tokens;
  assert.deepEqual(tokens, { input: 200, cacheRead: 40, cacheWrite: 0, output: 14, complete: true });
  assert.equal(reported["cache_creation.ephemeral_5m_input_tokens"], 6);
  assert.match(readFileSync(path.join(s.out, "run-1", "summary.md"), "utf8"), /wolfproof review/);
  assert.equal(r.record.reviewer.commit, execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim());
});

test("the run's environment has no login of the caller's, and the key is in no file", async (t) => {
  const s = setup(t);
  const env = { ...process.env, REVIEW_API_KEY: KEY, GITHUB_TOKEN: "callers-token", GH_TOKEN: "callers-token", HOME: "/callers-home" };
  const r = await replay(s, args(s, "--pay"), { env, preload: [standIn(s, ONE_COMMENT)] });
  assert.equal(r.code, 0, r.text);
  const seen = asked(s)[0].env;
  // macOS adds __CF…, and Node hands NODE_V8_COVERAGE to every child while coverage is measured.
  const own = Object.keys(seen).filter((k) => !/^(__CF|PATH$|REPLAY_|NODE_V8_COVERAGE$)/.test(k)).sort();
  assert.deepEqual(own, ["GITHUB_API_URL", "GITHUB_REPOSITORY", "GITHUB_TOKEN", "PR_NUMBER", "REVIEW_API_KEY"]);
  assert.deepEqual([seen.GITHUB_TOKEN, seen.GITHUB_REPOSITORY, seen.PR_NUMBER], ["none", "replay/replay", "0"]);
  assert.match(seen.GITHUB_API_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
  for (const f of filesUnder(s.out)) assert.ok(!readFileSync(f, "utf8").includes(KEY), f);
});

for (const [name, turns, code] of [
  ["a finished run", ONE_COMMENT, 0],
  ["a run whose gateway repeats the address in an error", "[async () => new Response(JSON.stringify({ error: { message: 'no such route: ' + url() } }), { status: 404 })]", 1],
]) {
  test(`the path of --base-url reaches the gateway and no file or line: ${name}`, async (t) => {
    const s = setup(t);
    const source = turns.replace("url()", JSON.stringify(`/team/${MARKER}/v1/messages and ${decodeURIComponent(MARKER)}`));
    const r = await replay(s, args(s, "--pay", "--base-url", `https://gateway.example/team/${MARKER}`), { preload: [standIn(s, source)] });
    assert.equal(r.code, code, r.text);
    assert.equal(asked(s)[0].url, `https://gateway.example/team/${MARKER}/v1/messages`);
    assert.equal(r.record.providerAddress, "https://gateway.example");
    assert.match(r.text, /go to anthropic at https:\/\/gateway\.example\./);
    if (code) assert.match(r.record.runs[0].why, /404: no such route: \/team\/\[path\]\/v1\/messages and \[path\]/);
    for (const form of [MARKER, decodeURIComponent(MARKER)]) {
      assert.ok(!r.text.includes(form), r.text);
      for (const f of filesUnder(s.out)) assert.ok(!readFileSync(f, "utf8").includes(form), f);
    }
  });
}

for (const where of ["deployments/stand-in-1", "anthropic", "provider", "rejected"]) {
  test(`a --base-url that ends in ${where} leaves the run's own fields as they are`, async (t) => {
    const s = setup(t);
    const fields = async (out, base) => {
      const o = { ...s, out: path.join(s.dir, out) };
      const r = await replay(o, args(o, "--pay", "--model", "stand-in-1", ...base), { preload: [standIn(s, ONE_COMMENT)] });
      assert.equal(r.code, 0, r.text);
      const { calls, ...run } = JSON.parse(readFileSync(path.join(o.out, "run-1", "run.json"), "utf8"));
      return { run, rejected: r.record.runs[0].rejected, summary: readFileSync(path.join(o.out, "run-1", "summary.md"), "utf8") };
    };
    const plain = await fields("plain", []);
    assert.deepEqual([plain.run.model, plain.run.provider, plain.rejected.offDiff], ["stand-in-1", "anthropic", 1]);
    assert.deepEqual(await fields("gateway", ["--base-url", `https://gateway.example/${where}`]), plain);
  });
}

// The path of --base-url, the model, what the gateway's error says, and what is kept of it.
const IN_AN_ERROR = [
  ["abcdefgh/abcdefgh-marker9", "some-model-1", "no /abcdefgh/abcdefgh-marker9", "no /[path]/[path]"],
  ["abcdefgh-marker9/abcdefgh", "some-model-1", "no /abcdefgh-marker9/abcdefgh", "no /[path]/[path]"],
  ["some-mod/some-model-1", "some-model-1", "no some-model-1 at /some-mod/some-model-1", "no some-model-1 at /[path]/some-model-1"],
  ["some-model-1/some-mod", "some-model-1", "no some-model-1 at /some-model-1/some-mod", "no some-model-1 at /some-model-1/[path]"],
  ["v1/some-model-1", "some-model-1-20261001", "no some-model-1-20261001 at /v1/some-model-1", "no some-model-1-20261001 at /v1/[path]"],
  ["team/some-mod-marker9", "team/some-mod", "no team/some-mod at /team/some-mod-marker9", "no team/some-mod at /team/[path]"],
  ["a+b(c$&.*d", "some-model-1", "no /a+b(c$&.*d or /aab(c$&xxd", "no /[path] or /aab(c$&xxd"],
];
for (const [where, model, said, kept] of IN_AN_ERROR) {
  test(`what a gateway's error says of ${where} with the model ${model}`, async (t) => {
    const s = setup(t);
    const no = `[async () => new Response(JSON.stringify({ error: { message: ${JSON.stringify(`it said: ${said}.`)} } }), { status: 404 })]`;
    const r = await replay(s, args(s, "--pay", "--model", model, "--base-url", `https://gateway.example/${where}`), { preload: [standIn(s, no)] });
    const file = (name) => readFileSync(path.join(s.out, "run-1", name), "utf8");
    for (const text of [r.record.runs[0].why, JSON.parse(file("run.json")).error, file("log.txt"), r.text]) assert.ok(text.includes(`it said: ${kept}.`), text);
    // The summary writes it as Markdown that shows it as plain text.
    assert.ok(file("summary.md").replace(/[\\`\u200b]/g, "").replaceAll("&amp;", "&").includes(`it said: ${kept}.`), file("summary.md"));
  });
}

test("an error the reviewer cuts in the middle of a part keeps no piece of 8 characters of it", async (t) => {
  const s = setup(t);
  const no = `[async () => new Response(JSON.stringify({ error: { message: ${JSON.stringify(`${"x ".repeat(230)}at /abcdefgh-marker9`)} } }), { status: 404 })]`;
  const r = await replay(s, args(s, "--pay", "--base-url", "https://gateway.example/abcdefgh-marker9"), { preload: [standIn(s, no)] });
  assert.match(r.record.runs[0].why, /x at \/\[path\]$/);
  for (const f of filesUnder(path.join(s.out, "run-1"))) assert.ok(!readFileSync(f, "utf8").includes("abcdefgh"), f);
  assert.ok(!r.text.includes("abcdefgh"), r.text);
});

test("the key and the parts of a path are hidden wherever they meet", () => {
  for (const [key, parts, names, text, kept] of [
    ["the-key-1", ["the-key-1"], [], "a the-key-1 b", "a [key] b"],
    ["the-key-1", ["part-the-key-1-end"], [], "a part-the-key-1-end b", "a [key] b"],
    ["the-key-1", ["the-key-"], [], "a the-key-1 the-key-2", "a [key] [path]2"],
    ["the-key-1", [], ["model-the-key-1"], "a model-the-key-1", "a model-[key]"],
    ["the-key-1", ["abcdefgh", "efghijkl"], [], "a abcdefghijkl b", "a [path] b"],
    ["the-key-1", ["abababab"], [], "ababababab", "[path]"],
    ["the-key-1", ["abcdefgh"], ["", undefined, "x-abc"], "x-abcdefgh x-abc", "x-[path] x-abc"],
    ["the-key-1", ["abcdefghijkl"], [], "a abcdefghi", "a [path]"],
    ["the-key-1", ["abcdefghijkl"], [], "a abcdefg", "a abcdefg"],
    ["the-key-1", ["abcdefgh"], [], "", ""],
  ])
    assert.equal(hider(key, parts, names)(text), kept);
});

test("with --base-result the summary lists what the change adds, and the model's input is the same", async (t) => {
  const s = setup(t);
  const record = (line) => ({ id: `sast:rule:app.js:${line}`, check: "sast", file: "app.js", line, blocking: true, known: false, reviewed: false });
  const scan = (...lines) => JSON.stringify({ exitCode: 1, findings: lines.map((l) => ({ message: `sast: number ${l}: app.js:${l}.` })), advisories: [], records: lines.map(record), summary: [{ check: "sast", ran: true }] });
  const [result, base] = [path.join(s.dir, "result.json"), path.join(s.dir, "base.json")];
  writeFileSync(result, scan(1, 2));
  writeFileSync(base, scan(1));
  const given = ["--result", result, "--root", "/scanned"];
  const [one, two] = [{ ...s, out: path.join(s.dir, "first") }, { ...s, out: path.join(s.dir, "second") }];
  const [plain, r] = [await replay(one, args(one, ...given)), await replay(two, args(two, ...given, "--base-result", base))];
  assert.deepEqual([plain.code, r.code], [0, 0], plain.text + r.text);
  assert.match(readFileSync(path.join(two.out, "summary.md"), "utf8"), /#### Added by this change \(1\)\n\n- .*number 2: app\.js:2\./);
  assert.doesNotMatch(readFileSync(path.join(one.out, "summary.md"), "utf8"), /Added by this change/);
  const { "added.json": added, "base-result.json": kept, ...rest } = r.record.sha256;
  assert.match(added + kept, /^[0-9a-f]{128}$/);
  assert.deepEqual(rest, plain.record.sha256);
});

test("without --pay nothing is asked of anyone, with a key at hand too", async (t) => {
  const s = setup(t);
  const r = await replay(s, args(s), { preload: [standIn(s, "[]")] });
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(asked(s), []);
  assert.deepEqual([r.record.paid, r.record.runs], [false, []]);
  assert.deepEqual(readdirSync(s.out).sort(), ["input", "replay.json", "summary.md"]);
  assert.match(readFileSync(path.join(s.out, "input", "diff.patch"), "utf8"), /^\+two\(\);$/m);
  assert.match(readFileSync(path.join(s.out, "input", "prompt.md"), "utf8"), /pr-head/);
  assert.match(r.record.sha256["prompt.md"], /^[0-9a-f]{64}$/);
});

test("replay.json has the hash of every file in input/ and of the rulebook, and other earlier comments change one", async (t) => {
  const s = setup(t);
  const [result, existing] = [path.join(s.dir, "result.json"), path.join(s.dir, "existing.json")];
  writeFileSync(result, JSON.stringify({ findings: [], advisories: [] }));
  const hashes = async (out, body) => {
    writeFileSync(existing, JSON.stringify([{ path: "app.js", line: 2, body }]));
    const o = { ...s, out: path.join(s.dir, out) };
    const r = await replay(o, args(o, "--existing", existing, "--result", result, "--root", "/scanned"));
    assert.equal(r.code, 0, r.text);
    const input = path.join(o.out, "input");
    const { "rulebook/checks.md": rulebook, ...files } = r.record.sha256;
    assert.match(rulebook, /^[0-9a-f]{64}$/);
    assert.deepEqual(files, Object.fromEntries(readdirSync(input).sort().map((f) => [f, createHash("sha256").update(readFileSync(path.join(input, f))).digest("hex")])));
    assert.deepEqual(Object.keys(files), ["diff.patch", "existing.json", "files.txt", "prompt.md", "result.json", "sorted.json"]);
    return r.record.sha256;
  };
  const [one, two] = [await hashes("first", "an earlier comment"), await hashes("second", "another one")];
  assert.notEqual(one["existing.json"], two["existing.json"]);
  assert.equal(one["diff.patch"], two["diff.patch"]);
});

test("before the first request it says where the project's files go, and the most it can use", async (t) => {
  const s = setup(t);
  const r = await replay(s, args(s, "--pay", "--times", "2", "--max-input-tokens", "5000"), { preload: [standIn(s, ONE_COMMENT)] });
  assert.equal(r.code, 0, r.text);
  assert.match(r.lines[0], new RegExp(`every file of ${s.repo} the model asks for, go to anthropic at https://api\\.anthropic\\.com`));
  assert.match(r.lines[1], /2 run\(s\), each with at most 5000 input tokens, so 10000 at most/);
  assert.match(r.lines[2], /^run 1: finished/);
  assert.equal(r.record.runs.length, 2);
  assert.equal(r.record.limits.maxInputTokens, 5000);
});

test("the guard lets a request reach only the addresses it was given, and cannot be taken off", async (t) => {
  const s = setup(t);
  const hits = [];
  const server = http.createServer((req, res) => (hits.push(req.url), req.url === "/moved" ? res.writeHead(302, { location: "/elsewhere" }).end() : res.end("{}")));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const requests = path.join(s.dir, "requests");
  const ask = (code, env) =>
    new Promise((done) => {
      const c = spawn(process.execPath, ["--import", GUARD, "--input-type=module", "-e", code], { env: { PATH: process.env.PATH, REPLAY_REQUESTS: requests, ...env } });
      let out = "";
      c.stdout.on("data", (d) => (out += d));
      c.on("close", () => done(out.trim()));
    });
  const fetchIt = `try { await fetch("${url}/a"); console.log("reached"); } catch (e) { console.log(e.message); }`;
  assert.match(await ask(fetchIt, { REPLAY_ALLOW: "https://api.anthropic.com" }), /was refused/);
  assert.match(await ask(fetchIt, {}), /was refused/);
  assert.match(await ask(`try { globalThis.fetch = () => {}; } catch { console.log("kept"); } ${fetchIt}`, {}), /^kept\n.*was refused/);
  assert.match(await ask(`try { await fetch(new Request("${url}/a")); console.log("reached"); } catch (e) { console.log(e.message); }`, {}), /was refused/);
  assert.deepEqual(hits, []);
  assert.equal(await ask(fetchIt, { REPLAY_ALLOW: url }), "reached");
  assert.notEqual(await ask(fetchIt.replace("/a", "/moved"), { REPLAY_ALLOW: url }), "reached");
  assert.deepEqual(hits, ["/a", "/moved"]);
  // A provider's request needs replay.mjs to be there still.
  const provider = { REPLAY_ALLOW: url, REPLAY_PROVIDER: url };
  assert.match(await ask(fetchIt, { ...provider, REPLAY_PARENT: "1" }), /has ended/);
  assert.equal(await ask(fetchIt, { ...provider, REPLAY_PARENT: String(process.pid) }), "reached");
  assert.deepEqual(hits, ["/a", "/moved", "/a"]);
  assert.deepEqual(readFileSync(requests, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.refused).map((l) => l.refused), [url, url, url, url]);
});

test("a run that asks for another address fails, and the address is named", async (t) => {
  const s = setup(t);
  // A file loaded after the guard stands for a version that calls somewhere else.
  const stray = path.join(s.dir, "stray.mjs");
  writeFileSync(stray, `if (process.argv[2] === "run") await fetch("https://example.invalid/x").catch(() => {});\n`);
  const r = await replay(s, args(s, "--pay"), { preload: [standIn(s, ONE_COMMENT), GUARD, stray] });
  assert.equal(r.code, 1);
  assert.equal(r.record.runs[0].status, "failed");
  assert.match(r.record.runs[0].why, /https:\/\/example\.invalid/);
});

test("a run whose comments did not all come here fails", async (t) => {
  const s = setup(t);
  const swallow = standIn(s, ONE_COMMENT);
  writeFileSync(swallow, readFileSync(swallow, "utf8").replace("return real(url, init);", 'return Promise.resolve(new Response("{}", { status: 201 }));'));
  const r = await replay(s, args(s, "--pay"), { preload: [swallow] });
  assert.equal(r.code, 1);
  assert.match(r.record.runs[0].why, /counted 1 comment\(s\) and 0 came here/);
});

test("a link that leads out of the project is not written, and is counted", async (t) => {
  const s = setup(t, (repo) => {
    writeFileSync(path.join(path.dirname(repo), "private.txt"), "the machine's own\n");
    mkdirSync(path.join(repo, "lib"));
    writeFileSync(path.join(repo, "lib", "x.js"), "inside();\n");
    symlinkSync(path.join(path.dirname(repo), "private.txt"), path.join(repo, "absolute"));
    symlinkSync("../../../../../../../../../../../../etc", path.join(repo, "lib", "up"));
    symlinkSync("absolute", path.join(repo, "by-another"));
    symlinkSync("lib/up/hosts", path.join(repo, "through-a-folder"));
    symlinkSync("nowhere", path.join(repo, "broken"));
    symlinkSync("lib", path.join(repo, "kept"));
  });
  // What is in pr-head while the model is at work, seen by the stand-in, and what its tools answer.
  const seen = path.join(s.dir, "seen.json");
  const look = `[
    async () => {
      const { readdirSync, writeFileSync } = await import("node:fs");
      writeFileSync(${JSON.stringify(seen)}, JSON.stringify(readdirSync("pr-head", { recursive: true }).sort()));
      return answer(["absolute", "by-another", "through-a-folder", "lib/up/hosts", "kept/x.js"].map((p) => call("read_file", { path: "pr-head/" + p })));
    },
    async () => answer([text]),
  ]`;
  const r = await replay(s, args(s, "--pay"), { preload: [standIn(s, look)] });
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(r.record.linksLeftOut, { outside: 4, broken: 1 });
  const files = JSON.parse(readFileSync(seen, "utf8"));
  assert.deepEqual(files.filter((f) => !f.startsWith("kept/")), ["app.js", "kept", "lib", "lib/x.js"]);
  const answers = asked(s)[1].body.messages.at(-1).content;
  assert.deepEqual(answers.map((a) => Boolean(a.is_error)), [true, true, true, true, false]);
  assert.match(answers[4].content, /inside\(\)/);
  assert.ok(!JSON.stringify(asked(s)).includes("the machine's own"));
});

test("a run stopped at the time limit keeps what was used until then", async (t) => {
  const s = setup(t);
  const slow = standIn(s, `[async () => answer([call("create_inline_comment", { path: "app.js", line: 2, body: "first" })], ${USAGE}), never]`);
  const r = await replay(s, args(s, "--pay"), { preload: [slow], limitMs: 4000 });
  assert.equal(r.code, 1);
  const [run] = r.record.runs;
  assert.equal(run.status, "stopped");
  assert.match(run.why, /time limit/);
  assert.deepEqual([run.tokens.input, run.tokens.output, run.tokens.complete], [100, 7, false]);
  assert.deepEqual(run.requests, { sent: 2, answered: 1, refused: [] });
  assert.equal(run.turns, "not known");
  assert.deepEqual(run.comments.map((c) => c.body), ["first"]);
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  test(`a run stopped by ${signal} says so, never counts a zero, and leaves no folder behind`, async (t) => {
    const s = setup(t);
    const tmp = path.join(s.dir, "tmp");
    mkdirSync(tmp);
    const start = path.join(s.dir, "start.mjs");
    writeFileSync(start, `import { main } from ${JSON.stringify(pathToFileURL(SCRIPT).href)};\nprocess.exitCode = await main(process.argv.slice(2), { preload: [${JSON.stringify(standIn(s, "[never]"))}] });\n`);
    const c = spawn(process.execPath, [start, ...args(s, "--pay", "--times", "3")], { env: { PATH: process.env.PATH, TMPDIR: tmp, REVIEW_API_KEY: KEY }, stdio: "ignore" });
    t.after(() => c.kill("SIGTERM"));
    const closed = new Promise((done) => c.on("close", done));
    for (let i = 0; i < 400 && !asked(s).length; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(asked(s).length, 1);
    // What is on disk if the process had no chance to write again.
    const early = JSON.parse(readFileSync(path.join(s.out, "replay.json"), "utf8")).runs[0];
    assert.deepEqual([early.status, early.tokens.input, early.requests], ["started", "not known", "not known"]);
    c.kill(signal);
    assert.equal(await closed, signal === "SIGTERM" ? 143 : 130);
    const { runs } = JSON.parse(readFileSync(path.join(s.out, "replay.json"), "utf8"));
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, "stopped");
    assert.match(runs[0].why, new RegExp(signal));
    const { input, cacheRead, cacheWrite, output, complete } = runs[0].tokens;
    assert.deepEqual([input, cacheRead, cacheWrite, output, complete], ["not known", "not known", "not known", "not known", false]);
    assert.deepEqual(readdirSync(tmp), []);
  });
}

test("token counts are the provider's own, and one it did not report is not known", () => {
  const answer = (usage) => ({ answered: 200, model: "m", usage });
  const openai = used([{ sent: true }, answer({ prompt_tokens: 50, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 30 } })], "openai").tokens;
  assert.deepEqual([openai.input, openai.cacheRead, openai.cacheWrite, openai.output, openai.complete], [20, 30, "not known", 5, true]);
  const plain = used([{ sent: true }, answer({ prompt_tokens: 50, completion_tokens: 5 })], "openai").tokens;
  assert.deepEqual([plain.input, plain.cacheRead], [50, "not known"]);
  const none = used([{ sent: true }, { answered: 529, model: null, usage: null }], "anthropic").tokens;
  assert.deepEqual([none.input, none.output, none.complete], ["not known", "not known", false]);
  assert.deepEqual(none.reported, {});
});

test("the project's clone is as it was, and nothing is left in the temporary folder", async (t) => {
  const s = setup(t);
  writeFileSync(path.join(s.repo, "app.js"), "in the index only\n");
  s.git("add", "app.js");
  writeFileSync(path.join(s.repo, "app.js"), "not committed\n");
  writeFileSync(path.join(s.repo, ".git", "hooks", "post-index-change"), `#!/bin/sh\ntouch ${s.dir}/hook-ran\n`, { mode: 0o755 });
  const state = () => [s.git("for-each-ref"), s.git("status", "--porcelain"), s.git("worktree", "list"), s.git("count-objects", "-v"), readFileSync(path.join(s.repo, ".git", "config"), "utf8"), lstatSync(path.join(s.repo, ".git", "index")).size];
  s.git("status");
  rmSync(path.join(s.dir, "hook-ran"), { force: true });
  const before = state();
  rmSync(path.join(s.dir, "hook-ran"), { force: true });
  // A temporary folder of this test's own: another run on this machine keeps its folders in the shared one.
  const [tmp, shared] = [path.join(s.dir, "tmp"), process.env.TMPDIR];
  mkdirSync(tmp);
  t.after(() => (shared === undefined ? delete process.env.TMPDIR : (process.env.TMPDIR = shared)));
  process.env.TMPDIR = tmp;
  const r = await replay(s, args(s));
  assert.equal(r.code, 0, r.text);
  assert.ok(!existsSync(path.join(s.dir, "hook-ran")), "the clone's hooks do not run");
  assert.deepEqual(state(), before);
  assert.deepEqual(readdirSync(tmp), []);
});

// What a clone's own .git folder can say: a command for a file's content on its way to disk, one for its text in a
// diff, the form of a diff, and another commit in place of one. On GitHub there is none of it.
for (const [name, set] of [
  ["a filter", (s, command) => s.git("config", "filter.mine.smudge", command)],
  ["a textconv", (s, command) => s.git("config", "diff.mine.textconv", command)],
  ["diff.noprefix", (s) => s.git("config", "diff.noprefix", "true")],
  ["a replacement of the head commit", (s) => s.git("replace", s.head, s.git("commit-tree", "-m", "other", `${s.base}^{tree}`))],
]) {
  test(`${name} set in the project's clone changes nothing in the input`, async (t) => {
    const s = setup(t, (repo) => {
      writeFileSync(path.join(repo, ".gitattributes"), "crlf.txt text eol=crlf\n");
      writeFileSync(path.join(repo, "crlf.txt"), "a line\r\n");
    });
    const input = () => ["diff.patch", "files.txt", "sorted.json"].map((f) => readFileSync(path.join(s.out, "input", f), "utf8"));
    assert.equal((await replay(s, args(s))).code, 0);
    const plain = input();
    assert.match(plain[0], /^\+\+\+ b\/app\.js$/m);
    rmSync(s.out, { recursive: true });

    const ran = path.join(s.dir, "ran");
    set(s, `sh -c 'touch "${ran}"; echo changed'`);
    mkdirSync(path.join(s.repo, ".git", "info"), { recursive: true });
    writeFileSync(path.join(s.repo, ".git", "info", "attributes"), "app.js diff=mine filter=mine\n");
    const seen = path.join(s.dir, "seen.json");
    const look = `[async () => {
      const { readFileSync, writeFileSync } = await import("node:fs");
      writeFileSync(${JSON.stringify(seen)}, JSON.stringify(["app.js", "crlf.txt"].map((f) => readFileSync("pr-head/" + f, "utf8"))));
      return answer([text]);
    }]`;
    const r = await replay(s, args(s, "--pay"), { preload: [standIn(s, look)] });
    assert.equal(r.code, 0, r.text);
    assert.ok(!existsSync(ran), "no command set in the clone runs");
    assert.deepEqual(input(), plain);
    // The project's own .gitattributes holds, as in a checkout on GitHub.
    assert.deepEqual(JSON.parse(readFileSync(seen, "utf8")), ["one();\ntwo();\n", "a line\r\n"]);
  });
}

test("a linked worktree, a shallow clone, a bare one and one that borrows its objects give the same input", async (t) => {
  const s = setup(t);
  const git = (...a) => execFileSync("git", a, { cwd: s.dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  s.git("worktree", "add", "-q", "--detach", path.join(s.dir, "linked"), s.base);
  git("clone", "-q", "--depth", "2", pathToFileURL(s.repo).href, "shallow");
  git("clone", "-q", "--bare", s.repo, "bare.git");
  git("clone", "-q", "--shared", s.repo, "borrows");
  git("clone", "-q", "--shared", "borrows", "borrows: twice");
  let first = null;
  for (const name of ["project", "linked", "shallow", "bare.git", "borrows", "borrows: twice"]) {
    const out = path.join(s.dir, `out-${name.replace(/\W/g, "")}`);
    const r = await replay({ ...s, out }, args({ ...s, out, repo: path.join(s.dir, name) }));
    assert.equal(r.code, 0, `${name}: ${r.text}`);
    first ??= r.record.sha256;
    assert.deepEqual(r.record.sha256, first, name);
  }
});

test("a scan, earlier comments and globs to leave out reach the version's own commands", async (t) => {
  const s = setup(t);
  const result = path.join(s.dir, "result.json");
  const existing = path.join(s.dir, "existing.json");
  writeFileSync(result, readFileSync(path.join(ROOT, "test", "fixtures", "result.json")));
  writeFileSync(existing, JSON.stringify([{ path: "app.js", line: 2, body: "earlier" }]));
  const r = await replay(s, args(s, "--result", result, "--root", "/the/runner", "--existing", existing, "--paths-ignore", "*.js"));
  assert.equal(r.code, 0, r.text);
  assert.equal(r.record.scan.root, "/the/runner");
  assert.equal(r.record.existing, 1);
  assert.equal(JSON.parse(readFileSync(path.join(s.out, "input", "sorted.json"), "utf8")).scan.ran, true);
  assert.match(readFileSync(path.join(s.out, "input", "existing.json"), "utf8"), /earlier/);
});

test("wrong use is refused before anything is written or asked", async (t) => {
  const s = setup(t);
  const inRepo = path.join(s.repo, "out");
  const full = path.join(s.dir, "full");
  mkdirSync(full);
  writeFileSync(path.join(full, "x"), "");
  const list = path.join(s.dir, "list.json");
  writeFileSync(list, "[]");
  const preload = [standIn(s, "[]")];
  const without = (name) => args(s).filter((_, i, a) => a[i] !== name && a[i - 1] !== name);
  for (const [argv, why, env] of [
    [args(s, "--max-tokens", "5"), /max-tokens/],
    [args(s, "extra"), /extra/],
    [without("--head"), /--head is missing/],
    [args(s, "--pay"), /REVIEW_API_KEY/, {}],
    [args(s, "--times", "2"), /--pay/],
    [args(s, "--pay", "--times", "6"), /from 1 to 5/],
    [args(s, "--pay", "--max-input-tokens", "1e9"), /whole number/],
    [args(s, "--provider", "openai"), /--model/],
    [args(s, "--provider", "other"), /anthropic or openai/],
    [args(s, "--base-url", "http://gateway.example"), /https/],
    [args(s, "--base-url", `https://gateway.example/v1?api-key=${MARKER}`), /without a query/],
    [args(s, "--base-url", `https://gateway.example/v1#${MARKER}`), /without a query \(\?\) or a fragment/],
    [args(s, "--result", list), /go together/],
    [args(s, "--result", list, "--root", "/x"), /--result is not what/],
    [args(s, "--head", "no-such"), /--head no-such is not a commit/],
    [args(s, "--head", "--output=x"), /head/],
    [args(s, "--repo", s.dir), /not a git repository/],
    [args(s, "--base-result", "b.json"), /--base-result goes with --result/],
    [args(s, "--out", inRepo), /inside the repository/],
    [args(s, "--out", full), /new or empty/],
  ]) {
    const r = await replay(s, argv, { preload, ...(env ? { env } : {}) });
    assert.equal(r.code, 2, `${argv.slice(10).join(" ")}: ${r.text}`);
    assert.match(r.text, why);
    assert.ok(!r.text.includes(MARKER), r.text);
  }
  assert.ok(!existsSync(s.out) && !existsSync(inRepo));
  assert.deepEqual(asked(s), []);
});

test("the commands are called with the options review.yml gives them", () => {
  const options = (text) => [...text.matchAll(/--[a-z][a-z-]*/g)].map((m) => m[0]).sort();
  const workflow = readFileSync(path.join(ROOT, ".github", "workflows", "review.yml"), "utf8");
  const script = readFileSync(SCRIPT, "utf8");
  for (const name of ["sort", "prompt", "run"]) {
    const there = new RegExp(`node "\\$CLI" ${name} ((?:.*\\\\\\n)*.*)`).exec(workflow)[1];
    const here = new RegExp(`\\[\\s*"${name}", [^;]*?\\n\\s*\\]`).exec(script)[0];
    // The workflow puts sort's --result and --base-result in "${args[@]}".
    assert.deepEqual(options(here).filter((o) => name !== "sort" || !["--result", "--base-result"].includes(o)), options(there), name);
  }
  assert.ok(!/"(existing|check|skills-post|skills-scan)", "--|"--post"/.test(script), "nothing that posts or asks GitHub is started");
});
