// The real SkillSpector, through skills-scan and its relay, against local https endpoints that fail
// the way a free tier or a misconfigured gateway does. No key and no model: each endpoint is a stand-in
// on this machine. CI's skillspector job runs it after installing SkillSpector at the pinned commit:
//
//   node test/skillspector-live.mjs .skillspector/.venv/bin/skillspector
//
// Each case must end "not checked" with the relay's reason, every request must reach only the team's
// endpoint with the key, and the redirect's target must get nothing.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const bin = path.resolve(process.argv[2] || ".skillspector/.venv/bin/skillspector");
const CLI = fileURLToPath(new URL("../plugins/wolfproof-review/scripts/review.mjs", import.meta.url));
const FIXTURE = fileURLToPath(new URL("./fixtures/skill", import.meta.url));
const tmp = () => mkdtempSync(path.join(tmpdir(), "wr-live-"));
const KEY = ["sk", "live", "relay", "fedcba9876543210fedcba9876543210"].join("-");

const certDir = tmp();
const made = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", path.join(certDir, "key.pem"), "-out", path.join(certDir, "cert.pem"), "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { encoding: "utf8" });
assert.equal(made.status, 0, made.stderr);
const CERT = { key: readFileSync(path.join(certDir, "key.pem")), cert: readFileSync(path.join(certDir, "cert.pem")), path: path.join(certDir, "cert.pem") };

async function endpoint(answer) {
  const seen = [];
  const server = https.createServer({ key: CERT.key, cert: CERT.cert }, (req, res) => {
    req.resume();
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers });
      const a = answer(req);
      res.writeHead(a.status ?? 200, { "content-type": "application/json", ...(a.headers || {}) });
      res.end(JSON.stringify(a.body ?? {}));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { seen, url: `https://localhost:${server.address().port}`, close: () => new Promise((r) => (server.closeAllConnections(), server.close(r))) };
}

function scan(args) {
  const work = tmp();
  const repo = tmp();
  mkdirSync(path.join(repo, "s"));
  for (const n of readdirSync(FIXTURE)) if (n === "SKILL.md") writeFileSync(path.join(repo, "s", n), readFileSync(path.join(FIXTURE, n)));
  writeFileSync(path.join(work, "plan.json"), JSON.stringify({ units: [{ root: "s", kind: "skill" }], over: [] }));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, "skills-scan", "--plan", path.join(work, "plan.json"), "--repo", repo, "--skillspector", bin, "--minutes", "6", "--out", path.join(work, "skills.json"), ...args], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_EXTRA_CA_CERTS: CERT.path, REVIEW_API_KEY: KEY },
      stdio: ["ignore", "inherit", "inherit"],
    });
    child.on("close", (status) => resolve({ status, result: JSON.parse(readFileSync(path.join(work, "skills.json"), "utf8")) }));
  });
}

const other = await endpoint(() => ({ body: {} }));
const cases = [
  ["openai, every request rate-limited", "openai", "/v1", () => ({ status: 429, headers: { "retry-after": "0" }, body: { error: { message: "rate limited" } } }), /rate-limited: \d+/],
  ["openai, every answer empty", "openai", "/v1", () => ({ body: { id: "x", object: "chat.completion", model: "m", choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "stop" }] } }), /answered empty: \d+/],
  ["openai, redirected to another host", "openai", "/v1", (req) => ({ status: 307, headers: { location: `${other.url}${req.url}` } }), /redirected \(not followed\): \d+/],
  ["anthropic with a base-url, redirected to another host", "anthropic", "/anthropic", (req) => ({ status: 307, headers: { location: `${other.url}${req.url}` } }), /redirected \(not followed\): \d+/],
];
let failed = 0;
for (const [name, provider, basePath, answer, want] of cases) {
  console.log(`\n== ${name}`);
  const team = await endpoint(answer);
  const started = Date.now();
  try {
    const r = await scan(["--provider", provider, "--base-url", `${team.url}${basePath}`, "--model", provider === "openai" ? "test/model:free" : ""]);
    const u = r.result.units[0];
    console.log(`   ${Math.round((Date.now() - started) / 1000)} s, ${team.seen.length} request(s) to the endpoint; ${u.status}: ${u.notChecked.join(" | ")}`);
    assert.equal(r.status, 0);
    assert.ok(team.seen.length > 0, "SkillSpector called its model through the relay");
    for (const s of team.seen) {
      assert.ok(s.url.startsWith(`${basePath}/`), s.url);
      if (provider === "openai") assert.equal(s.headers.authorization, `Bearer ${KEY}`);
      else assert.equal(s.headers["x-api-key"], KEY);
    }
    assert.equal(u.status, "unchecked");
    assert.ok(u.notChecked.some((x) => want.test(x)), `the relay's reason, ${want}`);
    assert.deepEqual([r.result.provider, r.result.measured], [provider, false]);
  } catch (err) {
    failed++;
    console.log(`   FAILED: ${err.message}`);
  } finally {
    await team.close();
  }
}
console.log(`\nthe redirect's target got ${other.seen.length} request(s)`);
if (other.seen.length) failed++;
await other.close();
process.exit(failed ? 1 : 0);
