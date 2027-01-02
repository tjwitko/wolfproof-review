#!/usr/bin/env node
// Runs a given version of the reviewer on a given change, and posts nothing. For comparing versions.
//
//   node scripts/replay.mjs --reviewer REF --repo DIR --base COMMIT --head COMMIT --out DIR
//       [--result F --root DIR [--base-result F]] [--existing F] [--paths-ignore GLOBS]
//       [--provider P] [--model M] [--base-url U] [--max-comments N] [--max-input-tokens N]
//       [--pay [--times N]]
//
//   --reviewer   a tag or commit of wolfproof-review, in the clone this script is in (v0.3.0 or later)
//   --repo       a local clone that has both commits; it is read, never changed, and nothing is fetched
//   --out        a new or empty folder outside any repository
//   --result     wolfproof's --json result for the head commit, and --root the folder it was made in
//   --base-result  the same for the commit the change started from: the summary then lists what the change adds
//   --existing   comments already on the pull request, as a JSON list
//   --pay        call the model, with the key in REVIEW_API_KEY. Without it no model is called: the sorted
//                findings, the prompt and the summary are written, and that is all
//   --times      how many times the model reviews the same input, 1 to 5
//
// The version's own scripts run, unchanged, in the folders review.yml gives them. What keeps its comments
// here: no command that only posts is started, the GitHub API it is given is a server in this process, its
// environment holds no GitHub token, and replay-guard.mjs lets it reach that server and the provider only.
// The project's own code is never run.
//
// Exit 0: done. 1: a run did not finish; its files are written all the same. 2: a usage error.
// Stopped by a signal: 128 and the signal's number, with what was used so far in replay.json.

import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GUARD = path.join(HERE, "replay-guard.mjs");
const PLUGIN = ".wolfproof-review/plugins/wolfproof-review";
const CLI = `${PLUGIN}/scripts/review.mjs`;
const IN = ".wolfproof-review-input";
const BASE = ".wolfproof-review-base";
const PROVIDERS = { anthropic: "https://api.anthropic.com", openai: "https://api.openai.com" };
// The Review step's own limit in review.yml.
const LIMIT_MS = 25 * 60 * 1000;
const UNKNOWN = "not known";

class Usage extends Error {}
class Stopped extends Error {}

const OPTIONS = {
  reviewer: { type: "string" },
  repo: { type: "string" },
  base: { type: "string" },
  head: { type: "string" },
  out: { type: "string" },
  result: { type: "string" },
  root: { type: "string" },
  "base-result": { type: "string" },
  existing: { type: "string" },
  "paths-ignore": { type: "string", default: "" },
  provider: { type: "string", default: "anthropic" },
  model: { type: "string", default: "" },
  "base-url": { type: "string", default: "" },
  "max-comments": { type: "string", default: "15" },
  "max-input-tokens": { type: "string", default: "1000000" },
  pay: { type: "boolean", default: false },
  times: { type: "string", default: "1" },
};

function whole(o, name, max) {
  const n = Number(o[name]);
  if (!/^[1-9]\d*$/.test(o[name]) || n > max) throw new Usage(`--${name} is a whole number from 1 to ${max}`);
  return n;
}

/** The options, checked: a typing error is refused here, before anything is made or paid for. */
function readOptions(argv, env) {
  let o;
  try {
    o = parseArgs({ args: argv, options: OPTIONS, strict: true, allowPositionals: false }).values;
  } catch (err) {
    throw new Usage(err.message);
  }
  for (const name of ["reviewer", "repo", "base", "head", "out"]) if (!o[name]) throw new Usage(`--${name} is missing`);
  if (Boolean(o.result) !== Boolean(o.root)) throw new Usage("--result and --root go together: the result, and the folder it was made in");
  if (o["base-result"] && !o.result) throw new Usage("--base-result goes with --result: it is what the result is compared with");
  if (!PROVIDERS[o.provider]) throw new Usage(`--provider is ${Object.keys(PROVIDERS).join(" or ")}`);
  if (o.provider !== "anthropic" && !o.model) throw new Usage(`the ${o.provider} provider needs --model`);
  let providerOrigin = PROVIDERS[o.provider];
  let unsaid = [];
  if (o["base-url"]) {
    const u = URL.canParse(o["base-url"]) ? new URL(o["base-url"]) : null;
    if (u?.protocol !== "https:" || u.username || u.password) throw new Usage("--base-url is an https:// URL without a user name or password");
    // The reviewer puts its own path behind the address, so neither of these could work.
    if (/[?#]/.test(o["base-url"])) throw new Usage("--base-url is an address without a query (?) or a fragment (#)");
    providerOrigin = u.origin;
    // A gateway may take a token in the path, and repeat the path in an error.
    unsaid = u.pathname.split("/").filter((part) => part.length >= PIECE).flatMap((part) => [part, decoded(part)]);
  }
  const maxComments = whole(o, "max-comments", 50);
  const maxInputTokens = whole(o, "max-input-tokens", 9999999999);
  const times = whole(o, "times", 5);
  if (times > 1 && !o.pay) throw new Usage("--times goes with --pay: without it no model is called");
  if (o.pay && !env.REVIEW_API_KEY) throw new Usage("--pay needs the provider's key in REVIEW_API_KEY");
  return { ...o, providerOrigin, unsaid, maxComments, maxInputTokens, times };
}

function decoded(part) {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

const PIECE = 8;
/**
 * What takes the key and the parts of a provider's path out of a text, as [key] and [path]. All places are found in
 * the text as it came, and places that overlap go as one, so nothing of a part stays because another part is its
 * beginning. A run of 8 or more characters of a part counts too, since the reviewer cuts a long error. What stands
 * inside one of `names` stays: an error about the model is readable.
 */
export function hider(key, parts, names) {
  const places = (text, words) =>
    words.filter(Boolean).flatMap((word) => {
      const found = [];
      for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1)) found.push({ from: at, to: at + word.length });
      return found;
    });
  const pieces = (text) => {
    const found = [];
    for (let from = 0; from + PIECE <= text.length; from++) {
      let to = from + PIECE;
      const holding = parts.filter((part) => part.includes(text.slice(from, to)));
      if (!holding.length) continue;
      while (to < text.length && holding.some((part) => part.includes(text.slice(from, to + 1)))) to++;
      found.push({ from, to });
    }
    return found;
  };
  return (text) => {
    const named = places(text, names);
    const hidden = [
      ...places(text, [key]).map((p) => ({ ...p, as: "[key]" })),
      ...pieces(text).filter((p) => !named.some((n) => n.from <= p.from && p.to <= n.to)).map((p) => ({ ...p, as: "[path]" })),
    ].sort((a, b) => a.from - b.from);
    let out = "";
    let done = 0;
    for (let i = 0; i < hidden.length; ) {
      let { from, to, as } = hidden[i++];
      for (; i < hidden.length && hidden[i].from < to; i++) {
        to = Math.max(to, hidden[i].to);
        if (hidden[i].as === "[key]") as = "[key]";
      }
      out += text.slice(done, from) + as;
      done = to;
    }
    return out + text.slice(done);
  };
}

function json(file, what, ok) {
  let value;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Usage(`${what} could not be read as JSON (${err.code || "not valid JSON"})`);
  }
  if (!ok(value)) throw new Usage(`${what} is not what it should be`);
  return value;
}

/** The output folder, made when it is not there. Refused inside a repository: it will hold the project's code. */
function outFolder(out) {
  const full = path.resolve(out);
  let there = full;
  while (!existsSync(there)) there = path.dirname(there);
  for (let d = realpathSync(there); ; d = path.dirname(d)) {
    if (existsSync(path.join(d, ".git"))) throw new Usage(`--out is inside the repository ${d}; choose a folder outside it`);
    if (path.dirname(d) === d) break;
  }
  if (there === full && (!lstatSync(realpathSync(full)).isDirectory() || readdirSync(full).length)) throw new Usage("--out is not a new or empty folder");
  mkdirSync(full, { recursive: true, mode: 0o700 });
  return full;
}

// ---- Reading the two clones ---------------------------------------------------------------------

/**
 * Two ways to run git for one clone. `inClone` only looks up commits there. `clean` does all that reads files: it runs
 * in an empty repository of its own at `bare`, which borrows the clone's objects, with `tree` as its work tree. So
 * nothing in the clone's .git folder (a filter, a textconv, the form of a diff) has a say in what the reviewer is
 * given, as on GitHub: a clone that decrypts files on checkout gives them here as they are committed.
 */
function gitOn(dir, bare, tree) {
  const env = {
    PATH: process.env.PATH,
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  const call = (args, cwd, more) => execFileSync("git", args, { cwd, env: { ...env, ...more }, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  const inClone = (args) => call(args, dir);
  let objects;
  let format;
  try {
    objects = inClone(["rev-parse", "--path-format=absolute", "--git-path", "objects"]).replace(/\n$/, "");
    format = inClone(["rev-parse", "--show-object-format"]).trim();
  } catch {
    throw new Usage(`${dir} is not a git repository`);
  }
  call(["init", "--quiet", "--bare", "--template=", `--object-format=${format}`, bare], tree);
  // In quotes, because a colon would otherwise end the path.
  const borrow = { GIT_ALTERNATE_OBJECT_DIRECTORIES: `"${objects.replace(/["\\]/g, "\\$&")}"` };
  const clean = (args) => call([`--git-dir=${bare}`, `--work-tree=${tree}`, ...args], tree, borrow);
  return { inClone, clean };
}

function commit({ inClone }, name, what) {
  try {
    return inClone(["rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`]).trim();
  } catch {
    throw new Usage(`${what} ${name} is not a commit in that clone`);
  }
}

/** A commit's files, as the checkout in the workflow has them, in the work tree. */
function writeFiles({ clean }, sha) {
  clean(["read-tree", sha]);
  clean(["checkout-index", "--all"]);
}

/**
 * Takes out every link in `dir` that does not end at something inside it, and counts them. On GitHub such a link
 * leads to a runner made for the job; here it would lead to this machine's own files.
 */
export function dropLinksOut(dir) {
  const root = realpathSync(dir);
  const left = { outside: 0, broken: 0 };
  const links = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isSymbolicLink()) links.push(full);
      else if (e.isDirectory()) walk(full);
    }
  };
  walk(root);
  // Where each one leads is read with all of them in place, and again after some are gone: one that is
  // taken out can be part of another's way.
  for (let kept = links, before = -1; kept.length !== before; ) {
    before = kept.length;
    const ends = kept.map((link) => {
      try {
        const end = realpathSync(link);
        return end === root || end.startsWith(root + path.sep) ? null : "outside";
      } catch {
        return "broken";
      }
    });
    kept = kept.filter((link, i) => {
      if (!ends[i]) return true;
      rmSync(link);
      left[ends[i]]++;
      return false;
    });
  }
  return left;
}

// ---- What a run used ------------------------------------------------------------------------------

const KINDS = {
  anthropic: { input: "input_tokens", cacheRead: "cache_read_input_tokens", cacheWrite: "cache_creation_input_tokens", output: "output_tokens" },
  openai: { input: "prompt_tokens", cacheRead: "prompt_tokens_details.cached_tokens", cacheWrite: null, output: "completion_tokens" },
};

/** Every number in a provider's usage object, by its name there. */
function counts(usage, prefix = "", out = {}) {
  for (const [k, v] of Object.entries(usage && typeof usage === "object" ? usage : {})) {
    if (typeof v === "number") out[prefix + k] = v;
    else if (v && typeof v === "object" && !Array.isArray(v)) counts(v, `${prefix}${k}.`, out);
  }
  return out;
}

/**
 * What the guard's lines say was used. A count is the sum of what the provider reported, and "not known" when it
 * reported none: never a zero nobody reported. `complete` is false when a request has no token counts, because
 * it was cut off or failed, so the sums can be too low. An error answer has none either, so a run with one retry
 * after a 429 is not complete by this, though the provider may have charged nothing for it.
 */
export function used(lines, provider) {
  const sent = lines.filter((l) => l.sent).length;
  const answers = lines.filter((l) => l.answered);
  const reported = {};
  for (const a of answers) for (const [k, n] of Object.entries(counts(a.usage))) reported[k] = (reported[k] || 0) + n;
  const kind = (name) => (name !== null && name in reported ? reported[name] : UNKNOWN);
  const names = KINDS[provider];
  const tokens = { input: kind(names.input), cacheRead: kind(names.cacheRead), cacheWrite: kind(names.cacheWrite), output: kind(names.output) };
  // OpenAI's prompt_tokens holds the cached ones too; Anthropic's input_tokens does not.
  if (provider === "openai" && tokens.cacheRead !== UNKNOWN && tokens.input !== UNKNOWN) tokens.input -= tokens.cacheRead;
  return {
    models: [...new Set(answers.map((a) => a.model).filter(Boolean))],
    requests: { sent, answered: answers.length, refused: [...new Set(lines.filter((l) => l.refused).map((l) => l.refused))] },
    tokens: { ...tokens, complete: sent > 0 && answers.length === sent && answers.every((a) => Object.keys(counts(a.usage)).length > 0), reported },
  };
}

const requestLines = (file) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

// ---- GitHub's place -------------------------------------------------------------------------------

/** A server on this machine that keeps each comment the reviewer posts. `into` is the run's list, and its file. */
async function startRecorder() {
  const recorder = { into: null, other: [] };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let c = null;
      try {
        c = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        /* a request without a body */
      }
      const ok = req.method === "POST" && /\/pulls\/0\/comments$/.test(req.url) && recorder.into && c;
      if (ok) {
        const { list, file } = recorder.into;
        list.push({ path: c.path, line: c.line, ...(c.start_line ? { start_line: c.start_line } : {}), body: c.body });
        writeFileSync(file, JSON.stringify(list, null, 2) + "\n");
      } else recorder.other.push(`${req.method} ${req.url}`);
      res.writeHead(ok ? 201 : 404, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  recorder.url = `http://127.0.0.1:${server.address().port}`;
  recorder.close = () => {
    server.closeAllConnections();
    server.close();
  };
  return recorder;
}

// ---- The replay -----------------------------------------------------------------------------------

const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

/**
 * @param {string[]} argv the command line
 * @param {{env?: object, preload?: string[], limitMs?: number, log?: Function}} test for the tests: files loaded
 *   before the guard, such as a stand-in for the model, and another time limit
 * @returns {Promise<number>} the exit code
 */
export async function main(argv, { env = process.env, preload = [], limitMs = LIMIT_MS, log = console.log } = {}) {
  let child = null;
  let signal = null;
  const SIGNALS = { SIGINT: 2, SIGTERM: 15, SIGHUP: 1 };
  const onSignal = (s) => {
    signal ||= s;
    child?.kill("SIGKILL");
  };
  let work = null;
  let recorder = null;
  try {
    const o = readOptions(argv, env);
    const result = o.result ? json(o.result, "--result", (v) => v && typeof v === "object" && !Array.isArray(v)) : null;
    if (o["base-result"]) json(o["base-result"], "--base-result", (v) => v && typeof v === "object" && !Array.isArray(v));
    const existing = o.existing ? json(o.existing, "--existing", Array.isArray) : [];
    for (const s of Object.keys(SIGNALS)) process.on(s, onSignal);

    work = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wolfproof-replay-")));
    const at = (...p) => path.join(work, ...p);
    for (const d of [".wolfproof-review", "pr-head", IN, BASE]) mkdirSync(at(d));
    const reviewerGit = gitOn(HERE, at("reviewer.git"), at(".wolfproof-review"));
    const git = gitOn(path.resolve(o.repo), at("target.git"), at("pr-head"));
    const reviewer = commit(reviewerGit, o.reviewer, "--reviewer");
    const head = commit(git, o.head, "--head");
    const base = commit(git, o.base, "--base");
    let mergeBase;
    try {
      mergeBase = git.inClone(["merge-base", base, head]).trim();
    } catch {
      throw new Usage("--base and --head have no commit in common in that clone");
    }
    writeFiles(reviewerGit, reviewer);
    if (!existsSync(at(PLUGIN, "scripts", "agent.mjs"))) throw new Usage(`${o.reviewer} cannot be replayed: the scripts run the review themselves from v0.3.0 on`);
    if (o["base-result"] && !existsSync(at(PLUGIN, "scripts", "added.mjs"))) throw new Usage(`${o.reviewer} does not compare with the base, so --base-result says nothing to it`);
    const out = outFolder(o.out);

    // The change, with the workflow's own command, and the head's files without what the workflow removes.
    writeFiles(git, head);
    const noattr = git.clean(["hash-object", "-t", "tree", os.devNull]).trim();
    writeFileSync(at(IN, "diff.patch"), git.clean([`--attr-source=${noattr}`, "-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "-U0", "-M", mergeBase, head]));
    writeFileSync(at(IN, "files.txt"), git.clean(["ls-files", "-z"]));
    for (const f of [".git", ".claude", ".claude.json", ".mcp.json"]) rmSync(at("pr-head", f), { recursive: true, force: true });
    const linksLeftOut = dropLinksOut(at("pr-head"));
    if (result) writeFileSync(at(IN, "result.json"), readFileSync(o.result));
    if (o["base-result"]) writeFileSync(at(BASE, "base-result.json"), readFileSync(o["base-result"]));
    writeFileSync(at(IN, "existing.json"), JSON.stringify(existing, null, 2));
    writeFileSync(at(IN, "meta.json"), JSON.stringify({ head, mergeBase, scanNote: result ? "" : "No scan was given to this replay.", root: o.root || "" }));

    recorder = await startRecorder();
    // One of the version's own commands. Its environment is made here and holds nothing of this process's but PATH.
    const review = (args, { requests = "", key = "", limit = 0 } = {}) => {
      if (signal) throw new Stopped();
      return new Promise((resolve) => {
        let timedOut = false;
        const chunks = { out: [], all: [] };
        const imports = [...preload, GUARD].flatMap((f) => ["--import", f]);
        child = spawn(process.execPath, [...imports, CLI, ...args], {
          cwd: work,
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            PATH: process.env.PATH,
            GITHUB_API_URL: recorder.url,
            GITHUB_TOKEN: "none",
            GITHUB_REPOSITORY: "replay/replay",
            PR_NUMBER: "0",
            REPLAY_ALLOW: key ? `${recorder.url} ${o.providerOrigin}` : "",
            REPLAY_PROVIDER: o.providerOrigin,
            REPLAY_REQUESTS: requests,
            REPLAY_PARENT: String(process.pid),
            ...(key ? { REVIEW_API_KEY: key } : {}),
          },
        });
        const timer = limit ? setTimeout(() => ((timedOut = true), child.kill("SIGKILL")), limit) : null;
        child.stdout.on("data", (c) => (chunks.out.push(c), chunks.all.push(c)));
        child.stderr.on("data", (c) => chunks.all.push(c));
        let failed = null;
        child.on("error", (err) => (failed = err));
        child.on("close", (code) => {
          clearTimeout(timer);
          child = null;
          const text = (list) => Buffer.concat(list).toString("utf8");
          resolve({ code: failed ? null : code, timedOut, stdout: text(chunks.out), log: text(chunks.all) });
        });
      });
    };
    const step = async (args) => {
      const r = await review(args);
      if (signal) throw new Stopped();
      if (r.code !== 0) throw new Error(`${o.reviewer}'s ${args[0]} ended with ${r.code}: ${r.log.trim().slice(-500)}`);
      return r.stdout;
    };

    // Outside the folder the model reads, as in the workflow.
    const added = o["base-result"] ? ["--added", `${BASE}/added.json`] : [];
    await step([
      "sort", ...(result ? ["--result", `${IN}/result.json`] : []), "--diff", `${IN}/diff.patch`, "--files", `${IN}/files.txt`,
      "--root", o.root || "", "--ignore", o["paths-ignore"], "--meta", `${IN}/meta.json`, "--out", `${IN}/sorted.json`,
      ...added, ...(o["base-result"] ? ["--base-result", `${BASE}/base-result.json`] : []),
    ]);
    await step([
      "prompt", "--agent", `${PLUGIN}/agents/wolfproof-reviewer.md`, "--sorted", `${IN}/sorted.json`, "--diff", `${IN}/diff.patch`,
      "--code-dir", "pr-head", "--rulebook", `${PLUGIN}/rulebook/checks.md`, "--existing", `${IN}/existing.json`,
      "--max-comments", String(o.maxComments), "--out", `${IN}/prompt.md`,
    ]);

    mkdirSync(path.join(out, "input"));
    for (const f of readdirSync(at(IN))) if (f !== "meta.json") writeFileSync(path.join(out, "input", f), readFileSync(at(IN, f)));
    for (const f of readdirSync(at(BASE))) writeFileSync(path.join(out, "input", f), readFileSync(at(BASE, f)));
    const record = {
      made: new Date().toISOString(),
      reviewer: { asked: o.reviewer, commit: reviewer },
      target: { repo: path.resolve(o.repo), base, head, mergeBase },
      scan: result ? { root: o.root, note: "the result names no commit, so nothing here checked that it was made at the head" } : null,
      existing: existing.length,
      pathsIgnore: o["paths-ignore"],
      provider: o.provider,
      // Without the path of a --base-url: the record is kept, and a path can hold a token.
      providerAddress: o.providerOrigin,
      modelAsked: o.model || "the version's default",
      limits: { maxComments: o.maxComments, maxInputTokens: o.maxInputTokens, minutes: limitMs / 60000 },
      // By the name each file has in input/, so a file added there has its hash here too.
      sha256: {
        ...Object.fromEntries(readdirSync(path.join(out, "input")).sort().map((f) => [f, sha256(path.join(out, "input", f))])),
        "rulebook/checks.md": sha256(at(PLUGIN, "rulebook", "checks.md")),
      },
      linksLeftOut,
      paid: o.pay,
      runs: [],
    };
    const save = () => writeFileSync(path.join(out, "replay.json"), JSON.stringify(record, null, 2) + "\n");
    save();
    if (linksLeftOut.outside + linksLeftOut.broken) log(`links left out: ${linksLeftOut.outside} that lead out of the project, ${linksLeftOut.broken} that lead nowhere`);

    if (!o.pay) {
      writeFileSync(path.join(out, "summary.md"), await step(["summary", "--sorted", `${IN}/sorted.json`, ...added, "--status", "no-key"]));
      log(`no model was called. Written to ${out}`);
      return 0;
    }

    // Said for every project: whether a remote is private cannot be told from a clone.
    log(`The change, and every file of ${path.resolve(o.repo)} the model asks for, go to ${o.provider} at ${o.providerOrigin}.`);
    log(`${o.times} run(s), each with at most ${o.maxInputTokens} input tokens, so ${o.times * o.maxInputTokens} at most.`);
    const hide = hider(env.REVIEW_API_KEY, o.unsaid, [o.model, o.provider]);
    for (let n = 1; n <= o.times; n++) {
      if (signal) throw new Stopped();
      const dir = path.join(out, `run-${n}`);
      mkdirSync(dir);
      const requests = path.join(dir, "requests.ndjson");
      const comments = [];
      recorder.into = { list: comments, file: path.join(dir, "comments.json") };
      recorder.other = [];
      writeFileSync(recorder.into.file, "[]\n");
      rmSync(at(IN, "run.json"), { force: true });
      const run = { run: n, status: "started", why: null, ...used([], o.provider), requests: UNKNOWN, turns: UNKNOWN, rejected: UNKNOWN, comments };
      record.runs.push(run);
      save();
      const r = await review(
        [
          "run", "--provider", o.provider, "--model", o.model, "--base-url", o["base-url"], "--prompt", `${IN}/prompt.md`,
          "--code-dir", "pr-head", "--input-dir", IN, "--rulebook-dir", `${PLUGIN}/rulebook`, "--diff", `${IN}/diff.patch`,
          "--max-comments", String(o.maxComments), "--max-input-tokens", String(o.maxInputTokens), "--head", head, "--out", `${IN}/run.json`,
        ],
        { requests, key: env.REVIEW_API_KEY, limit: limitMs }
      );
      recorder.into = null;
      writeFileSync(path.join(dir, "log.txt"), hide(r.log));
      let own = null;
      try {
        own = JSON.parse(readFileSync(at(IN, "run.json"), "utf8"));
        // The one field with a provider's words in it. The summary is made from this file.
        if (typeof own.error === "string") own.error = hide(own.error);
        writeFileSync(at(IN, "run.json"), JSON.stringify(own, null, 2));
      } catch {
        /* stopped before it wrote one */
      }
      Object.assign(run, used(requestLines(requests), o.provider));
      if (own) {
        writeFileSync(path.join(dir, "run.json"), JSON.stringify(own, null, 2) + "\n");
        run.turns = own.turns;
        run.rejected = own.rejected ?? UNKNOWN;
      }
      // A run that had written its result was done, whatever came after.
      const cut = !own && (signal || r.timedOut);
      const why = cut && signal
        ? `stopped by ${signal}`
        : cut
          ? `stopped at the time limit of ${limitMs / 60000} minutes`
          : run.requests.refused.length
            ? `it asked for an address it may not reach: ${run.requests.refused.join(", ")}`
            : recorder.other.length
              ? `it asked GitHub for something else than a comment: ${recorder.other[0]}`
              : !own
                ? `it left no result (exit ${r.code})`
                : own.status !== "ran"
                  ? own.error || `its status is ${own.status}`
                  : own.posted !== comments.length
                    ? `it counted ${own.posted} comment(s) and ${comments.length} came here`
                    : null;
      run.status = why ? (cut ? "stopped" : "failed") : "finished";
      run.why = why;
      save();
      const t = run.tokens;
      log(`run ${n}: ${run.status}${why ? ` (${why})` : ""}, ${comments.length} comment(s); tokens: ${t.input} input, ${t.cacheRead} read from the cache, ${t.cacheWrite} written to it, ${t.output} output${t.complete ? "" : " (not complete)"}`);
      if (signal) throw new Stopped();
      writeFileSync(path.join(dir, "summary.md"), await step(["summary", "--sorted", `${IN}/sorted.json`, ...added, ...(own ? ["--run", `${IN}/run.json`] : []), "--status", "failed"]));
    }
    log(`Written to ${out}`);
    return record.runs.every((r) => r.status === "finished") ? 0 : 1;
  } catch (err) {
    if (err instanceof Stopped) {
      log(`replay: stopped by ${signal}`);
      return 128 + SIGNALS[signal];
    }
    log(`replay: ${err.message}`);
    return err instanceof Usage ? 2 : 1;
  } finally {
    recorder?.close();
    if (work) rmSync(work, { recursive: true, force: true });
    for (const s of Object.keys(SIGNALS)) process.off(s, onSignal);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
