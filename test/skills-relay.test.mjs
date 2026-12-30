// The skills job's relay to a team's own endpoint, against local https servers: where the key goes,
// that a redirect is not followed, and that a model call ending without an answer is not checked
// even when SkillSpector's report says nothing of it.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

import { answerKind, relayNotChecked, relayTarget, scrubKey, startRelay as realStartRelay } from "../plugins/wolfproof-review/scripts/skills-relay.mjs";
import { SKILLS_MODELS_PAGE, renderSkills, validResult } from "../plugins/wolfproof-review/scripts/skills.mjs";

const CLI = fileURLToPath(new URL("../plugins/wolfproof-review/scripts/review.mjs", import.meta.url));
const tmp = () => mkdtempSync(path.join(tmpdir(), "wr-relay-"));

// Every server a test opens is closed after the file too, so a failed assertion, which skips the
// test's own close, cannot keep the run from ending.
const open = new Set();
const track = (s) => (open.add(s), s);
after(() => Promise.all([...open].map((s) => s.close().catch(() => {}))));
const startRelay = async (o) => track(await realStartRelay(o));
// Assembled here, so no file holds a key-shaped string.
const KEY = ["sk", "test", "relay", "0123456789abcdef0123456789abcdef"].join("-");

// A certificate for localhost and 127.0.0.1, made for this run. The relay is told to trust it.
const CERT = (() => {
  const dir = tmp();
  const r = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", path.join(dir, "key.pem"), "-out", path.join(dir, "cert.pem"), "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { encoding: "utf8" });
  if (r.status !== 0) return null;
  return { key: readFileSync(path.join(dir, "key.pem")), cert: readFileSync(path.join(dir, "cert.pem")), certPath: path.join(dir, "cert.pem") };
})();
const needsCert = { skip: CERT ? false : "openssl is not available to make a test certificate" };

/** An https server that records each request and answers with `answer(req, body, n)`. */
async function endpoint(answer) {
  const seen = [];
  const server = https.createServer({ key: CERT.key, cert: CERT.cert }, (req, res) => {
    const parts = [];
    req.on("data", (c) => parts.push(c));
    req.on("end", () => {
      const body = Buffer.concat(parts).toString("utf8");
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      const a = answer(req, body, seen.length);
      if (a === "hang") return;
      res.writeHead(a.status ?? 200, { "content-type": "application/json", ...(a.headers || {}) });
      res.end(typeof a.body === "string" ? a.body : JSON.stringify(a.body ?? {}));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return track({
    seen,
    url: `https://localhost:${server.address().port}`,
    close: () => new Promise((r) => (server.closeAllConnections(), server.close(() => r()))),
  });
}

const OPENAI_OK = { choices: [{ message: { content: '{"findings": []}' }, finish_reason: "stop" }] };
const ANTHROPIC_OK = { content: [{ type: "text", text: '{"findings": []}' }], stop_reason: "end_turn" };

/** One request to the relay, as SkillSpector's client makes it. */
function ask(relay, { provider = "openai", token = relay.token, path: p = provider === "openai" ? "/chat/completions" : "/v1/messages", body = '{"q":1}', headers = {}, timeout = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const auth = provider === "openai" ? { authorization: `Bearer ${token}` } : { "x-api-key": token };
    // The path as given, not resolved by a URL first: a client can send "..".
    const { hostname, port } = new URL(relay.url);
    const req = http.request({ host: hostname, port, path: p, method: "POST", headers: { "content-type": "application/json", ...auth, ...headers } }, (res) => {
      const parts = [];
      res.on("data", (c) => parts.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts).toString("utf8") }));
    });
    req.on("error", reject);
    if (timeout) req.setTimeout(timeout, () => req.destroy(Object.assign(new Error("client timeout"), { code: "CLIENT_TIMEOUT" })));
    req.end(body);
  });
}
const settle = () => new Promise((r) => setTimeout(r, 50));

// ---- What an answer is --------------------------------------------------------------------------

test("answerKind: an answer with content or a tool call; empty, cut off or not JSON otherwise", () => {
  assert.equal(answerKind("openai", JSON.stringify(OPENAI_OK)), "answered");
  assert.equal(answerKind("openai", JSON.stringify({ choices: [{ message: { content: null, tool_calls: [{ function: { name: "r", arguments: '{"a":1}' } }] } }] })), "answered");
  assert.equal(answerKind("openai", JSON.stringify({ choices: [{ message: { content: [{ type: "text", text: "ok" }] } }] })), "answered");
  assert.equal(answerKind("openai", JSON.stringify({ choices: [{ message: { content: "  " }, finish_reason: "stop" }] })), "empty");
  assert.equal(answerKind("openai", JSON.stringify({ choices: [{ message: { content: null, tool_calls: [{ function: { name: "r", arguments: "" } }] } }] })), "empty");
  assert.equal(answerKind("openai", JSON.stringify({ choices: [] })), "empty");
  // A gateway's error in a 200, as some answer a rate limit.
  assert.equal(answerKind("openai", JSON.stringify({ error: { code: 429, message: "Rate limit exceeded" } })), "empty");
  assert.equal(answerKind("openai", JSON.stringify({ choices: [{ message: { content: "{" }, finish_reason: "length" }] })), "cut-off");
  assert.equal(answerKind("openai", JSON.stringify({ choices: [{ message: { content: "x" }, finish_reason: "content_filter" }] })), "cut-off");
  assert.equal(answerKind("anthropic", JSON.stringify(ANTHROPIC_OK)), "answered");
  assert.equal(answerKind("anthropic", JSON.stringify({ content: [{ type: "tool_use", name: "r", input: {} }] })), "answered");
  assert.equal(answerKind("anthropic", JSON.stringify({ content: [] })), "empty");
  assert.equal(answerKind("anthropic", JSON.stringify({ content: [{ type: "text", text: "" }] })), "empty");
  assert.equal(answerKind("anthropic", JSON.stringify({ content: [{ type: "text", text: "{" }], stop_reason: "max_tokens" })), "cut-off");
  assert.equal(answerKind("anthropic", JSON.stringify({ content: [{ type: "text", text: "no" }], stop_reason: "refusal" })), "cut-off");
  assert.equal(answerKind("openai", "<html>gateway</html>"), "not-json");
});

test("relayTarget: https only, the provider's own API by default, no user, query or fragment", () => {
  assert.equal(relayTarget("openai", "").url.href, "https://api.openai.com/v1");
  assert.equal(relayTarget("anthropic", "").url.href, "https://api.anthropic.com/");
  assert.equal(relayTarget("openai", "https://openrouter.ai/api/v1/").url.href, "https://openrouter.ai/api/v1");
  for (const bad of ["http://gw.example.net", "gw.example.net", "https://", "https://u:p@gw.example.net", "https://gw.example.net/v1?x=1", "https://gw.example.net/#a", "https://gw.example.net/ v1"]) {
    assert.ok(relayTarget("openai", bad).error, bad);
  }
  assert.match(relayTarget("gemini", "").error, /anthropic or openai/);
});

test("relayNotChecked: each call by how its last request ended, and nothing reaching the endpoint", () => {
  assert.deepEqual(relayNotChecked({ calls: new Map(), requests: 0 }), ["no model call reached the endpoint"]);
  assert.deepEqual(relayNotChecked({ calls: new Map([["a", "answered"], ["b", "other"]]), requests: 3 }), []);
  assert.deepEqual(relayNotChecked({ calls: new Map([["a", "answered"], ["b", "rate-limited"], ["c", "empty"], ["d", "rate-limited"]]), requests: 9 }), [
    "3 of 4 model call(s) did not complete (rate-limited: 2, answered empty: 1)",
  ]);
});

// ---- The relay, against an https endpoint ---------------------------------------------------------

test("relay: the key goes to the endpoint under its base path, and the placeholder and other headers stay", needsCert, async () => {
  const team = await endpoint(() => ({ body: OPENAI_OK, headers: { "retry-after": "0", "set-cookie": "a=b", "x-ratelimit-remaining": "9" } }));
  const relay = await startRelay({ provider: "openai", baseUrl: `${team.url}/api/v1`, apiKey: KEY, ca: CERT.cert });
  try {
    assert.match(relay.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.notEqual(relay.token, KEY);
    const r = await ask(relay, { headers: { "x-stainless-retry-count": "0", cookie: "c=d", "x-api-key": "other", "accept-encoding": "gzip" } });
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(r.body), OPENAI_OK);
    assert.equal(r.headers["x-ratelimit-remaining"], "9");
    assert.equal(r.headers["set-cookie"], undefined);
    assert.equal(team.seen.length, 1);
    const h = team.seen[0].headers;
    assert.equal(team.seen[0].url, "/api/v1/chat/completions");
    assert.equal(h.authorization, `Bearer ${KEY}`);
    assert.equal(h["x-stainless-retry-count"], "0");
    assert.equal(h["accept-encoding"], "identity");
    for (const k of ["cookie", "x-api-key"]) assert.equal(h[k], undefined, k);
    assert.ok(!JSON.stringify(team.seen).includes(relay.token), "the placeholder never leaves the runner");
    assert.deepEqual(relayNotChecked(relay.take()), []);
  } finally {
    await relay.close();
    await team.close();
  }
});

test("relay: anthropic with a base-url sends x-api-key to it, on the Messages API's path", needsCert, async () => {
  const team = await endpoint(() => ({ body: ANTHROPIC_OK }));
  const relay = await startRelay({ provider: "anthropic", baseUrl: `${team.url}/anthropic`, apiKey: KEY, ca: CERT.cert });
  try {
    const r = await ask(relay, { provider: "anthropic", headers: { "anthropic-version": "2023-06-01" } });
    assert.equal(r.status, 200);
    assert.equal(team.seen[0].url, "/anthropic/v1/messages");
    assert.equal(team.seen[0].headers["x-api-key"], KEY);
    assert.equal(team.seen[0].headers["anthropic-version"], "2023-06-01");
    assert.equal(team.seen[0].headers.authorization, undefined);
    assert.deepEqual(relayNotChecked(relay.take()), []);
  } finally {
    await relay.close();
    await team.close();
  }
});

test("relay: a request without the placeholder, or for another host, is refused and reaches nothing", needsCert, async () => {
  const team = await endpoint(() => ({ body: OPENAI_OK }));
  const relay = await startRelay({ provider: "openai", baseUrl: team.url, apiKey: KEY, ca: CERT.cert });
  try {
    assert.equal((await ask(relay, { token: "wrong" })).status, 403);
    assert.equal((await ask(relay, { token: KEY })).status, 403, "the real key is not the placeholder");
    // An absolute-form target, as a proxy request names another host.
    const abs = await new Promise((resolve) => {
      const req = http.request({ host: "127.0.0.1", port: new URL(relay.url).port, method: "POST", path: "http://evil.example.net/x", headers: { authorization: `Bearer ${relay.token}` } }, (res) => (res.resume(), resolve(res.statusCode)));
      req.end("{}");
    });
    assert.equal(abs, 403);
    const proto = await ask(relay, { path: "//evil.example.net/x" });
    assert.equal(proto.status, 403);
    assert.equal(team.seen.length, 0);
    assert.deepEqual(relayNotChecked(relay.take()), ["4 of 4 model call(s) did not complete (refused by the relay: 4)"]);
  } finally {
    await relay.close();
    await team.close();
  }
});

for (const provider of ["openai", "anthropic"]) {
  test(`relay: a redirect from the endpoint is not followed (${provider})`, needsCert, async () => {
    const other = await endpoint(() => ({ body: provider === "openai" ? OPENAI_OK : ANTHROPIC_OK }));
    for (const status of [301, 302, 307, 308]) {
      const team = await endpoint((req) => ({ status, headers: { location: `${other.url}${req.url}` }, body: "" }));
      const relay = await startRelay({ provider, baseUrl: team.url, apiKey: KEY, ca: CERT.cert });
      try {
        const r = await ask(relay, { provider });
        assert.equal(r.status, 502, `${status}`);
        assert.equal(r.headers.location, undefined, "no Location for SkillSpector's client to follow");
        assert.match(r.body, /redirect/);
        assert.equal(team.seen.length, 1);
        assert.equal(other.seen.length, 0, `${status}: the other host got nothing`);
        assert.deepEqual(relayNotChecked(relay.take()), ["1 of 1 model call(s) did not complete (redirected (not followed): 1)"]);
      } finally {
        await relay.close();
        await team.close();
      }
    }
    await other.close();
  });
}

test("relay: a call rate-limited to its last retry is not complete; one that recovers is", needsCert, async () => {
  let limit = 0;
  const team = await endpoint(() => (limit-- > 0 ? { status: 429, headers: { "retry-after": "0" }, body: { error: { message: "rate limited" } } } : { body: OPENAI_OK }));
  const relay = await startRelay({ provider: "openai", baseUrl: team.url, apiKey: KEY, ca: CERT.cert });
  try {
    // Recovered: two 429s, then the same body answered.
    limit = 2;
    for (let i = 0; i < 3; i++) await ask(relay, { body: '{"call":"a"}' });
    assert.deepEqual(relayNotChecked(relay.take()), []);
    // Retried out: every request with the body got a 429, and the client passed its retry-after on.
    limit = 3;
    const answers = [];
    for (let i = 0; i < 3; i++) answers.push(await ask(relay, { body: '{"call":"b"}' }));
    assert.deepEqual(answers.map((a) => [a.status, a.headers["retry-after"]]), [[429, "0"], [429, "0"], [429, "0"]]);
    await ask(relay, { body: '{"call":"c"}' });
    assert.deepEqual(relayNotChecked(relay.take()), ["1 of 2 model call(s) did not complete (rate-limited: 1)"]);
  } finally {
    await relay.close();
    await team.close();
  }
});

test("relay: an empty answer, a cut-off one, a server error and an unreachable endpoint are not complete", needsCert, async () => {
  const answers = [
    { body: { choices: [{ message: { content: "" }, finish_reason: "stop" }] } },
    { body: { choices: [{ message: { content: "{" }, finish_reason: "length" }] } },
    { status: 503, body: { error: { message: "overloaded" } } },
    { status: 400, body: { error: { message: "response_format is not supported" } } },
  ];
  const team = await endpoint((req, body, n) => answers[n - 1]);
  const relay = await startRelay({ provider: "openai", baseUrl: team.url, apiKey: KEY, ca: CERT.cert });
  try {
    for (let i = 0; i < answers.length; i++) await ask(relay, { body: `{"n":${i}}` });
    // A 400 is SkillSpector's to handle: it asks again in another shape, and records a failure if that fails.
    assert.deepEqual(relayNotChecked(relay.take()), ["3 of 4 model call(s) did not complete (a server error: 1, answered empty: 1, cut off: 1)"]);
  } finally {
    await relay.close();
    await team.close();
  }
  const closed = await endpoint(() => ({ body: OPENAI_OK }));
  const gone = closed.url;
  await closed.close();
  const relay2 = await startRelay({ provider: "openai", baseUrl: gone, apiKey: KEY, ca: CERT.cert });
  try {
    assert.equal((await ask(relay2)).status, 502);
    assert.deepEqual(relayNotChecked(relay2.take()), ["1 of 1 model call(s) did not complete (the endpoint was not reached: 1)"]);
  } finally {
    await relay2.close();
  }
});

test("relay: a call the client gave up on, or the endpoint never answered, timed out", needsCert, async () => {
  const team = await endpoint(() => "hang");
  const relay = await startRelay({ provider: "openai", baseUrl: team.url, apiKey: KEY, ca: CERT.cert, timeoutMs: 300 });
  try {
    await assert.rejects(ask(relay, { body: '{"a":1}', timeout: 100 }), { code: "CLIENT_TIMEOUT" });
    await settle();
    assert.deepEqual(relayNotChecked(relay.take()), ["1 of 1 model call(s) did not complete (timed out: 1)"]);
    const r = await ask(relay, { body: '{"b":1}' });
    assert.equal(r.status, 502);
    assert.deepEqual(relayNotChecked(relay.take()), ["1 of 1 model call(s) did not complete (timed out: 1)"]);
  } finally {
    await relay.close();
    await team.close();
  }
});

test("relay: a path that climbs out of the base path is refused and reaches nothing", needsCert, async () => {
  const team = await endpoint(() => ({ body: OPENAI_OK }));
  const relay = await startRelay({ provider: "openai", baseUrl: `${team.url}/api/v1`, apiKey: KEY, ca: CERT.cert });
  try {
    const out = ["/../../admin/keys", "/chat/../../x", "/..", "/../v1x/chat/completions", "/%2e%2e/admin", "/%2E%2E/admin", "/.%2e/admin", "/..%2fadmin", "/..%2Fadmin", "/..%5cadmin", "/\\..\\..\\admin"];
    for (const p of out) assert.equal((await ask(relay, { path: p })).status, 403, p);
    assert.equal(team.seen.length, 0, team.seen.map((x) => x.url).join(" "));
    assert.deepEqual(relayNotChecked(relay.take()), [`${out.length} of ${out.length} model call(s) did not complete (refused by the relay: ${out.length})`]);
    // A dot segment that stays under the base path is passed on, resolved.
    for (const p of ["/./chat/completions", "/x/../chat/completions"]) assert.equal((await ask(relay, { path: p })).status, 200, p);
    assert.deepEqual(team.seen.map((x) => x.url), ["/api/v1/chat/completions", "/api/v1/chat/completions"]);
  } finally {
    await relay.close();
    await team.close();
  }
  // With no base path, any path on the host is under it.
  const bare = await endpoint(() => ({ body: ANTHROPIC_OK }));
  const relay2 = await startRelay({ provider: "anthropic", baseUrl: bare.url, apiKey: KEY, ca: CERT.cert });
  try {
    assert.equal((await ask(relay2, { provider: "anthropic", path: "/../v1/messages" })).status, 200);
    assert.deepEqual(bare.seen.map((x) => x.url), ["/v1/messages"]);
  } finally {
    await relay2.close();
    await bare.close();
  }
});

test("relay: an answer that repeats the key reaches SkillSpector without it; one that does not is passed as is", needsCert, async () => {
  const filler = "x".repeat(5000);
  const answers = [
    { choices: [{ message: { content: `${filler} debug: Bearer ${KEY}` }, finish_reason: "stop" }] },
    { choices: [{ message: { content: `${filler} part ${KEY.slice(10, 30)}` }, finish_reason: "stop" }] },
  ];
  const team = await endpoint((req, body, n) => (n <= 2 ? { body: answers[n - 1] } : { body: '{"choices":[{"message":{"content":"sk-safe"},"finish_reason":"stop"}]}' }));
  const relay = await startRelay({ provider: "openai", baseUrl: team.url, apiKey: KEY, ca: CERT.cert });
  try {
    for (let i = 0; i < 2; i++) {
      const r = await ask(relay, { body: `{"q":${i}}` });
      assert.equal(r.status, 200);
      for (let j = 0; j + 8 <= KEY.length; j++) assert.ok(!r.body.includes(KEY.slice(j, j + 8)), `answer ${i} holds ${KEY.slice(j, j + 8)}`);
      assert.ok(r.body.includes("[redacted]") && r.body.includes(filler), "the rest of the answer, past 2000 characters, is kept");
      assert.ok(JSON.parse(r.body).choices, "still JSON");
    }
    const plain = await ask(relay, { body: '{"q":3}' });
    assert.equal(plain.body, '{"choices":[{"message":{"content":"sk-safe"},"finish_reason":"stop"}]}');
    assert.deepEqual(relayNotChecked(relay.take()), [], "an answer is still an answer");
  } finally {
    await relay.close();
    await team.close();
  }
});

test("scrubKey: every run of 8 or more of the key's characters, anywhere in a long text", () => {
  const long = `${"a".repeat(3000)}${KEY}${"b".repeat(3000)}${KEY.slice(-12)}`;
  assert.equal(scrubKey(long, KEY), `${"a".repeat(3000)}[redacted]${"b".repeat(3000)}[redacted]`);
  assert.equal(scrubKey("nothing here", KEY), "nothing here");
  assert.equal(scrubKey(`x ${KEY.slice(0, 7)} y`, KEY), `x ${KEY.slice(0, 7)} y`, "seven characters are not a match");
  assert.equal(scrubKey("a 12345 b", "12345"), "a [redacted] b");
});

test("relay: an error body never carries the key back to SkillSpector", needsCert, async () => {
  const echo = { error: { message: `Incorrect API key provided: ${KEY}` } };
  for (const status of [401, 403, 429, 500]) {
    const team = await endpoint(() => ({ status, body: echo }));
    const relay = await startRelay({ provider: "openai", baseUrl: team.url, apiKey: KEY, ca: CERT.cert });
    try {
      const r = await ask(relay);
      assert.equal(r.status, status);
      assert.ok(!r.body.includes(KEY.slice(8, 24)), `${status}: ${r.body}`);
      if (status < 404) assert.match(relayNotChecked(relay.take())[0], /the key was rejected: 1/);
    } finally {
      await relay.close();
      await team.close();
    }
  }
});

// ---- skills-scan, with a stand-in for SkillSpector that calls its model ---------------------------

// Records its environment in $HOME/seen.json, makes the calls $HOME/calls.json lists through the
// endpoint it was given, keeps what came back, and writes $HOME/report.json as its report whatever
// the calls gave: SkillSpector dropping a failed call without a record.
const FAKE = `#!/usr/bin/env node
const fs = require("node:fs");
const [, , , , , , , out] = process.argv;
const home = process.env.HOME;
const env = process.env;
fs.writeFileSync(home + "/seen.json", JSON.stringify({ env }));
const compat = env.SKILLSPECTOR_PROVIDER === "openai_compatible";
const base = compat ? env.SKILLSPECTOR_COMPAT_BASE_URL : env.ANTHROPIC_BASE_URL;
const key = compat ? env.SKILLSPECTOR_COMPAT_API_KEY : env.ANTHROPIC_API_KEY;
const calls = JSON.parse(fs.readFileSync(home + "/calls.json", "utf8"));
(async () => {
  const got = [];
  for (const body of calls) {
    try {
      const r = await fetch(base + (compat ? "/chat/completions" : "/v1/messages"), {
        method: "POST",
        headers: { "content-type": "application/json", ...(compat ? { authorization: "Bearer " + key } : { "x-api-key": key, "anthropic-version": "2023-06-01" }) },
        body: JSON.stringify(body),
        redirect: "follow",
      });
      got.push(r.status);
    } catch (e) { got.push(String(e.cause?.code || e.message)); }
  }
  fs.writeFileSync(home + "/got.json", JSON.stringify(got));
  fs.writeFileSync(out, fs.readFileSync(home + "/report.json"));
})();
`;

const CLEAN = {
  execution_successful: true,
  metadata: { llm_requested: true, llm_available: true, llm_calls_attempted: 3, llm_calls_succeeded: 3 },
  analysis_completeness: {
    is_complete: true,
    entirely_uninspected_files: 0,
    analyzer_statuses: ["meta_analyzer", "semantic_developer_intent", "semantic_quality_policy", "semantic_security_discovery"].map((analyzer_id) => ({ analyzer_id, status: "completed", failed: 0 })),
    scope_exclusions: [],
    ledger_exceptions: [],
    references: [],
  },
  issues: [],
};

function stand(calls) {
  const home = tmp();
  const bin = path.join(home, "skillspector");
  writeFileSync(bin, FAKE);
  chmodSync(bin, 0o755);
  writeFileSync(path.join(home, "calls.json"), JSON.stringify(calls));
  writeFileSync(path.join(home, "report.json"), JSON.stringify(CLEAN));
  const repo = tmp();
  mkdirSync(path.join(repo, "s"));
  writeFileSync(path.join(repo, "s/SKILL.md"), "# s\n");
  const work = tmp();
  writeFileSync(path.join(work, "plan.json"), JSON.stringify({ units: [{ root: "s", kind: "skill" }], over: [] }));
  return { home, bin, repo, work };
}

// Not spawnSync: the endpoints answer from this process.
function scan(s, args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, "skills-scan", "--plan", path.join(s.work, "plan.json"), "--repo", s.repo, "--skillspector", s.bin, "--out", path.join(s.work, "skills.json"), ...args], {
      env: { PATH: process.env.PATH, TMPDIR: tmpdir(), HOME: s.home, NODE_EXTRA_CA_CERTS: CERT?.certPath, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (status) => {
      let result = null;
      try {
        result = JSON.parse(readFileSync(path.join(s.work, "skills.json"), "utf8"));
      } catch {
        /* none */
      }
      let seen = null;
      try {
        seen = JSON.parse(readFileSync(path.join(s.home, "seen.json"), "utf8"));
      } catch {
        /* not run */
      }
      resolve({ status, stdout, stderr, result, seen });
    });
  });
}
const valuesOf = (env) => Object.values(env || {}).join("\n");

test("skills-scan, openai: SkillSpector's openai_compatible provider, pointed at the relay, never holds the key", needsCert, async () => {
  const team = await endpoint(() => ({ body: OPENAI_OK }));
  const s = stand([{ q: 1 }, { q: 2 }]);
  try {
    const r = await scan(s, ["--provider", "openai", "--base-url", `${team.url}/api/v1`, "--model", "some/model:free"], { REVIEW_API_KEY: KEY, SKILLSPECTOR_PROVIDER: "anthropic", SKILLSPECTOR_MAX_LLM_CONCURRENCY: "10", GITHUB_TOKEN: "placeholder-token" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.seen.env.SKILLSPECTOR_PROVIDER, "openai_compatible");
    assert.equal(r.seen.env.SKILLSPECTOR_MAX_LLM_CONCURRENCY, "2", "two calls at a time, whatever the runner has");
    assert.equal(r.seen.env.SKILLSPECTOR_MODEL, "some/model:free");
    assert.match(r.seen.env.SKILLSPECTOR_COMPAT_BASE_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(!valuesOf(r.seen.env).includes(KEY.slice(8, 24)), "no part of the key in SkillSpector's environment");
    for (const k of ["REVIEW_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "GITHUB_TOKEN", "NODE_EXTRA_CA_CERTS"]) assert.equal(r.seen.env[k], undefined, k);
    assert.deepEqual(team.seen.map((x) => [x.url, x.headers.authorization]), [["/api/v1/chat/completions", `Bearer ${KEY}`], ["/api/v1/chat/completions", `Bearer ${KEY}`]]);
    assert.equal(r.result.units[0].status, "checked", JSON.stringify(r.result.units[0]));
    assert.deepEqual([r.result.provider, r.result.model, r.result.gateway, r.result.measured], ["openai", "some/model:free", true, false]);
  } finally {
    await team.close();
  }
});

test("skills-scan, anthropic with a base-url: ANTHROPIC_BASE_URL is the relay, and the gateway gets the key", needsCert, async () => {
  const team = await endpoint(() => ({ body: ANTHROPIC_OK }));
  const s = stand([{ q: 1 }]);
  try {
    const r = await scan(s, ["--provider", "anthropic", "--base-url", team.url, "--model", ""], { REVIEW_API_KEY: KEY });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.seen.env.SKILLSPECTOR_PROVIDER, "anthropic");
    assert.equal(r.seen.env.SKILLSPECTOR_MODEL, "claude-sonnet-5-5");
    assert.equal(r.seen.env.SKILLSPECTOR_MAX_LLM_CONCURRENCY, undefined, "SkillSpector's own default, as measured");
    assert.match(r.seen.env.ANTHROPIC_BASE_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(!valuesOf(r.seen.env).includes(KEY.slice(8, 24)));
    assert.deepEqual(team.seen.map((x) => [x.url, x.headers["x-api-key"]]), [["/v1/messages", KEY]]);
    assert.equal(r.result.units[0].status, "checked");
    assert.deepEqual([r.result.gateway, r.result.measured], [true, false], "the measured model through a gateway is not what was measured");
  } finally {
    await team.close();
  }
});

test("skills-scan: a call rate-limited out, answered empty or redirected is not checked though the report is clean", needsCert, async () => {
  const other = await endpoint(() => ({ body: OPENAI_OK }));
  const cases = [
    [() => ({ status: 429, headers: { "retry-after": "0" }, body: { error: { message: "rate limited" } } }), /1 of 2 model call\(s\) did not complete \(rate-limited: 1\)/, (n) => n !== 1],
    [() => ({ body: { choices: [{ message: { content: "" }, finish_reason: "stop" }] } }), /2 of 2 model call\(s\) did not complete \(answered empty: 2\)/],
    [(req) => ({ status: 307, headers: { location: `${other.url}${req.url}` } }), /2 of 2 model call\(s\) did not complete \(redirected \(not followed\): 2\)/],
  ];
  for (const [fail, want, only = () => true] of cases) {
    const team = await endpoint((req, body, n) => (only(n) ? fail(req) : { body: OPENAI_OK }));
    const s = stand([{ q: 1 }, { q: 2 }]);
    try {
      const r = await scan(s, ["--provider", "openai", "--base-url", team.url, "--model", "m"], { REVIEW_API_KEY: KEY });
      assert.equal(r.status, 0, r.stderr);
      const u = r.result.units[0];
      assert.equal(u.status, "unchecked", JSON.stringify(u));
      assert.ok(u.notChecked.some((x) => want.test(x)), u.notChecked.join(" | "));
    } finally {
      await team.close();
    }
  }
  assert.equal(other.seen.length, 0, "the redirect's target got nothing");
  await other.close();
});

test("skills-scan: a scan that called no model through the relay is not checked", needsCert, async () => {
  const team = await endpoint(() => ({ body: OPENAI_OK }));
  const s = stand([]);
  try {
    const r = await scan(s, ["--provider", "openai", "--base-url", team.url, "--model", "m"], { REVIEW_API_KEY: KEY });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.result.units[0].notChecked, ["no model call reached the endpoint"]);
  } finally {
    await team.close();
  }
});

test("skills-scan: a setup it cannot run with is not checked, and SkillSpector is not started", async () => {
  for (const [args, env, want] of [
    [["--provider", "openai", "--model", ""], { REVIEW_API_KEY: KEY }, "the openai provider needs a model"],
    [["--provider", "openai", "--base-url", "http://gw.example.net/v1", "--model", "m"], { REVIEW_API_KEY: KEY }, "base-url must be an https:// URL"],
    [["--provider", "openai", "--model", "m"], {}, "the skills job has no API key"],
    [["--provider", "anthropic", "--base-url", "https://gw.example.net"], {}, "the skills job has no API key"],
    [["--provider", "gemini", "--model", "m"], { REVIEW_API_KEY: KEY }, 'the skills check runs with the anthropic or openai provider, not "gemini"'],
  ]) {
    const s = stand([{ q: 1 }]);
    const r = await scan(s, args, env);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.seen, null, `${want}: SkillSpector did not run`);
    assert.deepEqual(r.result.units[0].notChecked, [want]);
    assert.equal(r.result.units[0].status, "unchecked");
  }
});

test("skills-scan, anthropic and no base-url: as before, the key itself and no relay", async () => {
  const s = stand([]);
  const r = await scan(s, ["--provider", "anthropic", "--base-url", "", "--model", ""], { REVIEW_API_KEY: KEY, SKILLSPECTOR_PROVIDER: "openai_compatible", ANTHROPIC_BASE_URL: "https://gateway.example.net", SKILLSPECTOR_MAX_LLM_CONCURRENCY: "1" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.seen.env.SKILLSPECTOR_PROVIDER, "anthropic", "the runner's SKILLSPECTOR_PROVIDER is not passed through");
  assert.equal(r.seen.env.ANTHROPIC_API_KEY, KEY);
  for (const k of ["ANTHROPIC_BASE_URL", "SKILLSPECTOR_COMPAT_BASE_URL", "SKILLSPECTOR_COMPAT_API_KEY", "SKILLSPECTOR_MAX_LLM_CONCURRENCY"]) assert.equal(r.seen.env[k], undefined, k);
  // No relay, so no relay record: the clean report stands.
  assert.equal(r.result.units[0].status, "checked");
  assert.deepEqual([r.result.provider, r.result.model, r.result.gateway, r.result.measured], ["anthropic", "claude-sonnet-5-5", false, true]);
});

// ---- The summary --------------------------------------------------------------------------------

test("the summary links the models page on main, and this repository has that page", () => {
  const prefix = "https://github.com/tjwitko/wolfproof-review/blob/main/";
  assert.ok(SKILLS_MODELS_PAGE.startsWith(prefix), SKILLS_MODELS_PAGE);
  const page = fileURLToPath(new URL(`../${SKILLS_MODELS_PAGE.slice(prefix.length)}`, import.meta.url));
  assert.ok(existsSync(page), page);
});

test("renderSkills: a model or endpoint that was not measured is said; the measured one is not", () => {
  const plan = { units: [{ root: "s", kind: "skill" }], over: [] };
  const unit = { root: "s", kind: "skill", status: "checked", findings: [], notChecked: [], unresolved: [] };
  const say = (r) => renderSkills(plan, validResult({ status: "ran", units: [unit], ...r }));
  assert.doesNotMatch(say({ provider: "anthropic", model: "claude-sonnet-5-5", gateway: false, measured: true }), /treated as measured|skillspector-models/);
  assert.match(
    say({ provider: "openai", model: "some/model:free", gateway: true, measured: false }),
    /SkillSpector's check ran with `some\/model:free` on the `openai` provider through the workflow's `base-url`\. Only `claude-sonnet-5-5` on Anthropic's own API is treated as measured, and models differ in what they miss, so a directory without findings says less here\. \[Which model reads your agent files\]\(https:\/\/github\.com\/tjwitko\/wolfproof-review\/blob\/main\/docs\/skillspector-models\.md\) compares three\./,
  );
  assert.match(say({ provider: "openai", model: "gpt-x", gateway: false, measured: false }), /ran with `gpt-x` on the `openai` provider\. Only/);
  assert.match(say({ provider: "anthropic", model: "claude-sonnet-5-5", gateway: true, measured: false }), /ran with `claude-sonnet-5-5` on the `anthropic` provider through the workflow's `base-url`\. Only/);
  // A result without the field is not taken as measured, through validResult or without it.
  assert.match(say({}), /ran with a model it did not name on a provider it did not name\. Only/);
  assert.match(renderSkills(plan, { status: "ran", units: [unit] }), /ran with a model it did not name/);
  assert.match(say({ provider: "openai", model: "x` @team <img>", measured: false }), /`` x` @team <img> ``/);
});
