// The local review finds wolfproof in the project, or through WOLFPROOF_BIN.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { wolfproofCommand, pickSetupCopy, setupRoot, scanTimeout, scanNote, SCAN_TIMEOUT_DEFAULT_S } from "../plugins/wolfproof-review/scripts/lib.mjs";
import { installWolfproof, installedTags, missingTools, guardPackages, DONE } from "../plugins/wolfproof-review/scripts/setup.mjs";

const REVIEW = fileURLToPath(new URL("../plugins/wolfproof-review/scripts/review.mjs", import.meta.url));

test("wolfproofCommand: the project's own install first, then WOLFPROOF_BIN in each form", () => {
  const files = new Set(["/repo/node_modules/wolfproof/bin/validate.mjs", "/opt/wolfproof/bin/validate.mjs", "/opt/wolfproof", "/opt/empty", "/usr/local/bin/wolfproof", "/home/me/wp/bin/validate.mjs"]);
  const dirs = new Set(["/opt/wolfproof", "/opt/empty"]);
  const fs = { exists: (p) => files.has(p), isDir: (p) => dirs.has(p) };
  const at = (root, bin) => wolfproofCommand(root, { WOLFPROOF_BIN: bin, HOME: "/home/me" }, fs, "node");

  // The version the project chose wins over the machine's.
  assert.deepEqual(at("/repo", "/opt/wolfproof"), { file: "node", args: ["/repo/node_modules/wolfproof/bin/validate.mjs"], via: "this project's node_modules/wolfproof" });
  assert.match(at("/other", "").note, /not installed in this project \(node_modules\/wolfproof\), WOLFPROOF_BIN is not set, and \/wolfproof-review --setup has not been run/);
  assert.match(at("/other", "").note, /Run \/wolfproof-review --setup to install wolfproof/);
  assert.deepEqual(at("/other", "wolfproof"), { file: "wolfproof", args: [], via: "WOLFPROOF_BIN (wolfproof on PATH)" });
  assert.deepEqual(at("/other", "/opt/wolfproof/bin/validate.mjs"), { file: "node", args: ["/opt/wolfproof/bin/validate.mjs"], via: "WOLFPROOF_BIN (/opt/wolfproof/bin/validate.mjs)" });
  assert.deepEqual(at("/other", "/opt/wolfproof/"), { file: "node", args: ["/opt/wolfproof/bin/validate.mjs"], via: "WOLFPROOF_BIN (/opt/wolfproof/)" });
  assert.deepEqual(at("/other", "~/wp/bin/validate.mjs"), { file: "node", args: ["/home/me/wp/bin/validate.mjs"], via: "WOLFPROOF_BIN (~/wp/bin/validate.mjs)" });
  assert.deepEqual(at("/other", "/usr/local/bin/wolfproof"), { file: "/usr/local/bin/wolfproof", args: [], via: "WOLFPROOF_BIN (/usr/local/bin/wolfproof)" });
  assert.match(at("/other", "/opt/empty").note, /directory \/opt\/empty, which has no bin\/validate\.mjs/);
  assert.match(at("/other", "/nowhere/validate.mjs").note, /WOLFPROOF_BIN is set to \/nowhere\/validate\.mjs, which does not exist/);

  // A relative path is from the directory the review started in, and comes back absolute.
  const from = (cwd, bin) => wolfproofCommand("/other", { WOLFPROOF_BIN: bin, HOME: "/home/me" }, fs, "node", cwd);
  assert.deepEqual(from("/opt/x", "../wolfproof/bin/validate.mjs"), { file: "node", args: ["/opt/wolfproof/bin/validate.mjs"], via: "WOLFPROOF_BIN (../wolfproof/bin/validate.mjs)" });
  assert.deepEqual(from("/opt", "./wolfproof"), { file: "node", args: ["/opt/wolfproof/bin/validate.mjs"], via: "WOLFPROOF_BIN (./wolfproof)" });
  assert.deepEqual(from("/usr/local/lib", "../bin/wolfproof"), { file: "/usr/local/bin/wolfproof", args: [], via: "WOLFPROOF_BIN (../bin/wolfproof)" });
  assert.match(from("/repo/sub", "../wolfproof/bin/validate.mjs").note, /does not exist/);
});

// A repository with one change, and a stand-in for wolfproof outside it that reports one finding on
// the changed line, the way wolfproof's --json does.
function setup() {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wr-local-")));
  const work = path.join(dir, "work");
  const tmp = path.join(dir, "tmp");
  const tools = path.join(dir, "tools");
  const home = path.join(dir, "home");
  for (const d of [work, tmp, home, path.join(tools, "wolfproof", "bin")]) mkdirSync(d, { recursive: true });
  // The person running the review wrote this repository: their git identity is its commits' author.
  writeFileSync(path.join(home, ".gitconfig"), "[user]\n\temail = t@example.com\n");
  const git = (...a) => {
    const r = spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: work, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  };
  git("init", "-q", "-b", "main");
  writeFileSync(path.join(work, "app.py"), "import db\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  git("switch", "-qc", "feature");
  writeFileSync(path.join(work, "app.py"), "import db\ndb.run('SELECT * FROM t WHERE id=' + request.args['id'])\n");
  git("commit", "-qam", "change");
  const sub = path.join(work, "src", "deep");
  mkdirSync(sub, { recursive: true });

  const gate = path.join(tools, "wolfproof", "bin", "validate.mjs");
  writeFileSync(
    gate,
    `const project = process.cwd();
if (process.argv[2] !== "." || process.argv[3] !== "--json") process.exit(2);
console.log(JSON.stringify({ project, exitCode: 1, blocking: 1, incomplete: false, couldNotRun: [], reviewable: [],
  findings: [{ severity: "blocking", message: "sast: sql-injection — request data reaches a SQL statement: app.py:2" }], advisories: [] }));
`
  );
  const broken = path.join(tools, "broken.mjs");
  writeFileSync(broken, "process.stderr.write('boom'); process.exit(3);\n");
  chmodSync(gate, 0o755);
  // A stand-in that begins its JSON, then takes as long as SLOW_GATE_MS says before finishing it.
  const slow = path.join(tools, "slow.mjs");
  writeFileSync(
    slow,
    `process.stdout.write('{"project": ' + JSON.stringify(process.cwd()));
setTimeout(() => console.log(', "exitCode": 0, "blocking": 0, "incomplete": false, "couldNotRun": [], "reviewable": [], "findings": [], "advisories": []}'), Number(process.env.SLOW_GATE_MS));
`
  );
  // A stand-in that starts what wolfproof starts, a test run and a build, records their pids, and waits:
  // one shares its stdout, one ignores SIGTERM.
  const spawner = path.join(tools, "spawner.mjs");
  writeFileSync(
    spawner,
    `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const a = spawn("sleep", ["120"], { stdio: ["ignore", "inherit", "ignore"] });
const b = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(process.env.PIDS_FILE, JSON.stringify([a.pid, b.pid]));
process.stdout.write('{"project": "x"');
setInterval(() => {}, 1000);
`
  );
  const run = (bin, cwd = work, extra = {}) => {
    // A home of its own: a copy /wolfproof-review --setup installed on this machine is not one of the cases.
    const env = { ...process.env, TMPDIR: tmp, HOME: home, GIT_CONFIG_NOSYSTEM: "1", ...extra };
    delete env.WOLFPROOF_BIN;
    delete env.WOLFPROOF_REVIEW_SCAN_TIMEOUT;
    delete env.GIT_CONFIG_GLOBAL;
    delete env.XDG_CONFIG_HOME;
    Object.assign(env, extra);
    if (bin !== undefined) env.WOLFPROOF_BIN = bin;
    return spawnSync(process.execPath, [REVIEW, "local", ...(extra.ARGS ?? ["main"])], { cwd, encoding: "utf8", env });
  };
  const review = (bin, cwd = work, extra = {}) => {
    const r = run(bin, cwd, extra);
    assert.equal(r.status, 0, r.stderr);
    const dirOf = /^instructions: (.*)$/m.exec(r.stdout)[1].replace(/\/prompt\.md$/, "");
    return { out: r.stdout, sorted: JSON.parse(readFileSync(path.join(dirOf, "sorted.json"), "utf8")) };
  };
  return { dir, work, home, tools, gate, broken, slow, spawner, sub, git, run, review, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a local review runs the wolfproof WOLFPROOF_BIN names, and says when it could not", () => {
  const s = setup();
  try {
    for (const bin of [s.gate, path.join(s.tools, "wolfproof")]) {
      const { out, sorted } = s.review(bin);
      assert.match(out, new RegExp(`^wolfproof: WOLFPROOF_BIN \\(${bin.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\)$`, "m"));
      assert.doesNotMatch(out, /no scanner findings/);
      assert.ok(sorted.scan.ran);
      assert.deepEqual(sorted.findings.map((f) => [f.group, f.check]), [["changed-line", "sast"]]);
    }

    const none = s.review(undefined);
    assert.match(none.out, /WOLFPROOF_BIN is not set, and \/wolfproof-review --setup has not been run, so there are no scanner findings/);
    assert.ok(!none.sorted.scan.ran);

    assert.match(s.review("wolfproof-not-on-this-path").out, /wolfproof, from WOLFPROOF_BIN \(wolfproof-not-on-this-path on PATH\), did not produce a result \(it was not found\)/);
    assert.match(s.review(s.broken).out, /did not produce a result \(exit 3\)/);
  } finally {
    s.done();
  }
});

test("the scan runs for 45 minutes by default, WOLFPROOF_REVIEW_SCAN_TIMEOUT sets it in seconds, and running out says so", () => {
  assert.equal(SCAN_TIMEOUT_DEFAULT_S, 2700);
  assert.deepEqual(scanTimeout({}), { ms: 2_700_000 });
  assert.deepEqual(scanTimeout({ WOLFPROOF_REVIEW_SCAN_TIMEOUT: "" }), { ms: 2_700_000 });
  assert.deepEqual(scanTimeout({ WOLFPROOF_REVIEW_SCAN_TIMEOUT: "5400" }), { ms: 5_400_000 });
  assert.deepEqual(scanTimeout({ WOLFPROOF_REVIEW_SCAN_TIMEOUT: " 90 " }), { ms: 90_000 });
  for (const bad of ["0", "-1", "1.5", "90s", "45m", "1e3", "0x10", "1000000", "abc"]) {
    assert.match(scanTimeout({ WOLFPROOF_REVIEW_SCAN_TIMEOUT: bad }).error, /^WOLFPROOF_REVIEW_SCAN_TIMEOUT is ".*"; it is how long the scan may run, in whole seconds/, bad);
  }
  assert.match(scanNote({ error: { code: "ETIMEDOUT" }, status: null }, "x", 2_700_000), /did not finish within 45 minutes and was stopped, .* Set WOLFPROOF_REVIEW_SCAN_TIMEOUT/);
  assert.match(scanNote({ error: { code: "ETIMEDOUT" }, status: null }, "x", 90_000), /within 90 seconds/);
  assert.match(scanNote({ error: { code: "ETIMEDOUT" }, status: null }, "x", 60_000), /within 1 minute and/);

  const s = setup();
  try {
    // Stopped: the half-written result is not read as one, and the note names the limit and the setting.
    const cut = s.review(s.slow, undefined, { WOLFPROOF_REVIEW_SCAN_TIMEOUT: "1", SLOW_GATE_MS: "20000" });
    assert.match(cut.out, /did not finish within 1 second and was stopped, so there are no scanner findings; the review uses the rulebook alone\. Set WOLFPROOF_REVIEW_SCAN_TIMEOUT to a longer time/);
    assert.ok(!cut.sorted.scan.ran);
    // Given the time, the same stand-in finishes and its result is read.
    const done = s.review(s.slow, undefined, { WOLFPROOF_REVIEW_SCAN_TIMEOUT: "60", SLOW_GATE_MS: "1500" });
    assert.doesNotMatch(done.out, /did not finish|no scanner findings/);
    assert.ok(done.sorted.scan.ran);
    // A value that is not seconds stops the review, rather than putting back a limit it was set to raise.
    const bad = s.run(s.gate, undefined, { WOLFPROOF_REVIEW_SCAN_TIMEOUT: "45m" });
    assert.equal(bad.status, 2, bad.stdout + bad.stderr);
    assert.match(bad.stderr, /WOLFPROOF_REVIEW_SCAN_TIMEOUT is "45m"/);
  } finally {
    s.done();
  }
});

test("at the limit the review stops what wolfproof started, not only wolfproof", { skip: process.platform === "win32" }, () => {
  const s = setup();
  const pids = path.join(s.dir, "pids.json");
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  try {
    const t0 = Date.now();
    const cut = s.review(s.spawner, undefined, { WOLFPROOF_REVIEW_SCAN_TIMEOUT: "1", PIDS_FILE: pids });
    const took = Date.now() - t0;
    assert.match(cut.out, /did not finish within 1 second and was stopped/);
    assert.ok(!cut.sorted.scan.ran);
    // The one that ignores SIGTERM is killed after the grace period, and the review waits no longer.
    assert.ok(took < 20_000, `${took} ms`);
    const [shared, stubborn] = JSON.parse(readFileSync(pids, "utf8"));
    assert.deepEqual([alive(shared), alive(stubborn)], [false, false]);
  } finally {
    try {
      for (const pid of JSON.parse(readFileSync(pids, "utf8"))) if (alive(pid)) process.kill(pid, "SIGKILL");
    } catch {
      /* nothing was started */
    }
    s.done();
  }
});

test("a review stopped while wolfproof runs stops what wolfproof started", { skip: process.platform === "win32" }, async () => {
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
    const s = setup();
    const pids = path.join(s.dir, "pids.json");
    try {
      const env = { ...process.env, TMPDIR: path.join(s.dir, "tmp"), HOME: s.home, WOLFPROOF_BIN: s.spawner, PIDS_FILE: pids };
      delete env.WOLFPROOF_REVIEW_SCAN_TIMEOUT;
      const review = spawn(process.execPath, [REVIEW, "local", "main"], { cwd: path.join(s.dir, "work"), env, stdio: "ignore" });
      const exited = new Promise((resolve) => review.on("exit", (c, sig) => resolve([c, sig])));
      const t0 = Date.now();
      while (!existsSync(pids) && Date.now() - t0 < 15_000) await new Promise((r) => setTimeout(r, 50));
      assert.ok(existsSync(pids), "the stand-in did not start");
      await new Promise((r) => setTimeout(r, 200));
      review.kill(signal);
      assert.deepEqual(await exited, [code, null], signal);
      const started = JSON.parse(readFileSync(pids, "utf8"));
      await new Promise((r) => setTimeout(r, 200));
      assert.deepEqual(started.map(alive), [false, false], signal);
    } finally {
      try {
        for (const pid of JSON.parse(readFileSync(pids, "utf8"))) if (alive(pid)) process.kill(pid, "SIGKILL");
      } catch {
        /* nothing was started */
      }
      s.done();
    }
  }
});

test("a relative WOLFPROOF_BIN is from the directory the review starts in, not the repository's top", () => {
  const s = setup();
  try {
    // From two levels down, ../../../tools reaches the stand-in; from the top it would not.
    const bin = path.relative(s.sub, s.gate);
    assert.ok(!bin.startsWith("/") && bin.startsWith(".."), bin);
    const { out, sorted } = s.review(bin, s.sub);
    assert.doesNotMatch(out, /did not produce a result|no scanner findings/);
    assert.ok(sorted.scan.ran);
    assert.deepEqual(sorted.findings.map((f) => [f.group, f.check]), [["changed-line", "sast"]]);

    const dir = path.relative(s.sub, path.join(s.tools, "wolfproof"));
    assert.ok(s.review(dir, s.sub).sorted.scan.ran);
  } finally {
    s.done();
  }
});

test("a local review on a git without --attr-source still writes the diff, and says what it may miss", () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wr-oldgit-")));
  try {
    const work = path.join(dir, "work");
    const tmp = path.join(dir, "tmp");
    const bin = path.join(dir, "bin");
    for (const d of [work, tmp, bin]) mkdirSync(d, { recursive: true });
    const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
    // A git older than 2.40, as far as --attr-source goes: it answers the way those versions do.
    writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh
for a in "$@"; do
  case "$a" in --attr-source*) echo "unknown option: $a" >&2; echo "usage: git [-v | --version] ..." >&2; exit 129;; esac
done
exec "${realGit}" "$@"
`
    );
    chmodSync(path.join(bin, "git"), 0o755);
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tmp };
    delete env.WOLFPROOF_BIN;
    const git = (...a) => assert.equal(spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: work, env }).status, 0);
    git("init", "-q", "-b", "main");
    writeFileSync(path.join(work, "app.py"), "a = 1\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    git("switch", "-qc", "feature");
    writeFileSync(path.join(work, "app.py"), "a = 1\nb = 2\n");
    git("commit", "-qam", "change");
    const r = spawnSync(process.execPath, [REVIEW, "local", "main"], { cwd: work, encoding: "utf8", env });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^note: this git has no --attr-source \(it came in git 2\.40\)/m);
    const dirOf = /^instructions: (.*)$/m.exec(r.stdout)[1].replace(/\/prompt\.md$/, "");
    assert.match(readFileSync(path.join(dirOf, "diff.patch"), "utf8"), /\+\+\+ b\/app\.py\n@@ -1,0 \+2 @@/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- /wolfproof-review --all ---------------------------------------------------------------------

// A repository with no main or master, so a review of a change has no base to find, and a stand-in
// for wolfproof that reports findings on lines no change touches.
function auditRepo() {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "wr-audit-")));
  const work = path.join(dir, "work");
  const tmp = path.join(dir, "tmp");
  const home = path.join(dir, "home");
  for (const d of [path.join(work, "lib"), tmp, home]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(home, ".gitconfig"), "[user]\n\temail = t@example.com\n");
  const git = (...a) => {
    const r = spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: work, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  git("init", "-q", "-b", "trunk");
  writeFileSync(path.join(work, "app.py"), "import os\nos.system('ls ' + name)\n");
  writeFileSync(path.join(work, "lib", "old.py"), "x = 1\ny = 2\nKEY = 'sk-live'\n");
  git("add", "-A");
  git("commit", "-qm", "only commit");
  const gate = path.join(dir, "gate.mjs");
  writeFileSync(
    gate,
    `if (process.argv[2] !== "." || process.argv[3] !== "--json") process.exit(2);
console.log(JSON.stringify({ project: process.cwd(), exitCode: 1, blocking: 2, couldNotRun: ["semgrep"],
  findings: [{ message: "secrets: a key is committed: lib/old.py:3" }, { message: "sast: command-injection — input reaches a shell: app.py:2" }],
  advisories: [{ message: "deps: a package is two majors behind" }] }));
`
  );
  const run = (args, bin = gate) => {
    const env = { ...process.env, TMPDIR: tmp, HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
    delete env.WOLFPROOF_BIN;
    delete env.GIT_CONFIG_GLOBAL;
    delete env.XDG_CONFIG_HOME;
    if (bin) env.WOLFPROOF_BIN = bin;
    return spawnSync(process.execPath, [REVIEW, "local", ...args], { cwd: work, encoding: "utf8", env });
  };
  const dirOf = (out) => /^instructions: (.*)$/m.exec(out)[1].replace(/\/prompt\.md$/, "");
  return { work, tmp, home, git, run, dirOf, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("--all audits the whole repository: every finding, the auditor's instructions, no base needed", () => {
  const s = auditRepo();
  try {
    // Without --all there is no change to review here.
    assert.equal(s.run([]).status, 2);

    const r = s.run(["--all"]);
    assert.equal(r.status, 0, r.stderr);
    const head = s.git("rev-parse", "HEAD").trim();
    assert.match(r.stdout, /^findings: 2 blocking, 1 advisory$/m);
    assert.match(r.stdout, new RegExp(`^audit: the whole repository at ${head.slice(0, 7)} \\(2 files\\)$`, "m"));
    assert.doesNotMatch(r.stdout, /^base:/m);
    const dir = s.dirOf(r.stdout);
    assert.match(path.basename(dir), /^wolfproof-review-[0-9a-f]{12}-audit$/);

    const findings = JSON.parse(readFileSync(path.join(dir, "findings.json"), "utf8"));
    assert.deepEqual(
      findings.findings.map((f) => [f.severity, f.check, f.locations]),
      [
        ["blocking", "sast", [{ file: "app.py", line: 2 }]],
        ["blocking", "secrets", [{ file: "lib/old.py", line: 3 }]],
        ["advisory", "deps", []],
      ]
    );
    assert.deepEqual(findings.advisoryGroups, [{ check: "deps", place: null, count: 1, findings: [2] }]);
    assert.deepEqual(findings.scan.couldNotRun, ["semgrep"]);
    assert.deepEqual(findings.meta, { head, scanNote: "", mode: "audit" });
    assert.deepEqual(readFileSync(path.join(dir, "files.txt"), "utf8"), "app.py\nlib/old.py\n");

    const prompt = readFileSync(path.join(dir, "prompt.md"), "utf8");
    assert.match(prompt, /^You audit a whole repository/);
    assert.match(prompt, new RegExp(`at commit ${head}, with any uncommitted changes`));
    assert.match(prompt, /At most 30 findings of your own reading/);
    assert.match(s.run(["--all", "--max-findings", "5"]).stdout, /instructions:/);
    assert.match(readFileSync(path.join(dir, "prompt.md"), "utf8"), /At most 5 findings of your own reading/);

    // An audit is not a review of a change: the pull-request hook's records are left alone.
    assert.ok(!readdirSync(path.join(s.work, ".git")).includes("wolfproof-review.json"));
    assert.ok(!readdirSync(s.tmp).some((n) => /^wolfproof-review-[0-9a-f]{12}$/.test(n)));
  } finally {
    s.done();
  }
});

test("--all takes no base branch, and says when there are no scanner findings", () => {
  const s = auditRepo();
  try {
    for (const args of [["--all", "trunk"], ["trunk", "--all"]]) {
      const r = s.run(args);
      assert.equal(r.status, 2, args.join(" "));
      assert.match(r.stderr, /--all audits the whole repository and takes no base branch/);
    }

    const skipped = s.run(["--all", "--no-scan"]);
    assert.equal(skipped.status, 0, skipped.stderr);
    assert.match(skipped.stdout, /^Scan skipped \(--no-scan\)\.$/m);
    assert.doesNotMatch(skipped.stdout, /^findings:/m);
    const dir = s.dirOf(skipped.stdout);
    assert.match(readFileSync(path.join(dir, "prompt.md"), "utf8"), /- Scan skipped \(--no-scan\)\. Say so at the top of the report\./);
    assert.deepEqual(JSON.parse(readFileSync(path.join(dir, "findings.json"), "utf8")).findings, []);

    const none = s.run(["--all"], null);
    assert.equal(none.status, 0, none.stderr);
    assert.match(none.stdout, /WOLFPROOF_BIN is not set, and \/wolfproof-review --setup has not been run, so there are no scanner findings/);
  } finally {
    s.done();
  }
});

// ---- /wolfproof-review --setup -------------------------------------------------------------------

const PINNED = JSON.parse(readFileSync(new URL("../plugins/wolfproof-review/rulebook/SOURCE.json", import.meta.url), "utf8")).tag;

test("wolfproofCommand: the copy --setup installed comes after the project's own and WOLFPROOF_BIN", () => {
  const files = new Set(["/repo/node_modules/wolfproof/bin/validate.mjs", "/opt/wolfproof/bin/validate.mjs"]);
  const fs = { exists: (p) => files.has(p), isDir: () => false };
  const setup = (installed) => ({ root: "/home/me/.wolfproof-review/wolfproof", pinned: "v1.21.1", installed });
  const at = (root, bin, installed) => wolfproofCommand(root, { WOLFPROOF_BIN: bin, HOME: "/home/me" }, fs, "node", "/", setup(installed));

  assert.equal(setupRoot("/home/me"), "/home/me/.wolfproof-review/wolfproof");
  assert.deepEqual(at("/other", "", ["v1.21.1", "v1.20.0"]), { file: "node", args: ["/home/me/.wolfproof-review/wolfproof/v1.21.1/bin/validate.mjs"], via: "/wolfproof-review --setup (wolfproof v1.21.1)" });
  // Only an earlier release installed: it runs, and the review says to set up the pinned one.
  const older = at("/other", "", ["v1.9.0", "v1.20.0"]);
  assert.deepEqual(older.args, ["/home/me/.wolfproof-review/wolfproof/v1.20.0/bin/validate.mjs"]);
  assert.match(older.warn, /wolfproof v1\.20\.0 ran, from an earlier \/wolfproof-review --setup, but this plugin pins v1\.21\.1\. Run \/wolfproof-review --setup/);
  // The project's own install and WOLFPROOF_BIN are choices someone made, so they win.
  assert.equal(at("/repo", "", ["v1.21.1"]).via, "this project's node_modules/wolfproof");
  assert.equal(at("/other", "/opt/wolfproof/bin/validate.mjs", ["v1.21.1"]).via, "WOLFPROOF_BIN (/opt/wolfproof/bin/validate.mjs)");
  assert.ok(at("/other", "", []).note);

  assert.equal(pickSetupCopy(["v1.2.10", "v1.2.9", "junk"], "v9.0.0").tag, "v1.2.10", "the newest by version, not by name");
  assert.equal(pickSetupCopy([], "v1.0.0"), null);
});

test("missingTools reads the tools wolfproof --version lists as not found", () => {
  const report = "wolfproof 1.21.1\n  secret-guard     v1.1.0  node_modules x\ntools on PATH\n  node             26.5.1\n  gitleaks         not found\n  semgrep          1.180.0\n  docker           not found\n";
  assert.deepEqual(missingTools(report), ["gitleaks", "docker"]);
  assert.deepEqual(missingTools("wolfproof 1.0.0\n"), []);
});

/**
 * A stand-in for wolfproof's repository: release `tag`, whose package.json says `version`, with a
 * lockfile npm ci installs offline, and a bin/validate.mjs that answers --version and . --json.
 */
function fakeWolfproofRepo(dir, tag, version = tag.slice(1)) {
  const repo = path.join(dir, "wolfproof-src");
  rmSync(repo, { recursive: true, force: true });
  mkdirSync(path.join(repo, "bin"), { recursive: true });
  writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "wolfproof", version, type: "module" }));
  writeFileSync(path.join(repo, "package-lock.json"), JSON.stringify({ name: "wolfproof", version, lockfileVersion: 3, requires: true, packages: { "": { name: "wolfproof", version } } }));
  writeFileSync(
    path.join(repo, "bin", "validate.mjs"),
    `if (process.argv[2] === "--version") { console.log("wolfproof ${version}\\ntools on PATH\\n  gitleaks         8.30.1\\n  semgrep          not found"); process.exit(0); }
if (process.argv[2] !== "." || process.argv[3] !== "--json") process.exit(2);
console.log(JSON.stringify({ project: process.cwd(), exitCode: 1, blocking: 1, incomplete: false, couldNotRun: [], reviewable: [],
  findings: [{ severity: "blocking", message: "sast: sql-injection — request data reaches a SQL statement: app.py:2" }], advisories: [] }));
`
  );
  const git = (...a) => assert.equal(spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: repo }).status, 0);
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "release");
  git("tag", tag);
  const commit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).stdout.trim();
  return { url: `file://${repo}`, commit };
}

test("setup installs the release once, in its own folder, and a review then runs it", () => {
  const s = setup();
  try {
    const root = setupRoot(s.home);
    const { url, commit } = fakeWolfproofRepo(s.dir, PINNED);
    const first = installWolfproof({ root, tag: PINNED, commit, url });
    assert.equal(first.fresh, true);
    assert.equal(first.dir, path.join(root, PINNED));
    assert.equal(first.commit, commit);
    assert.deepEqual(installedTags(root), [PINNED]);
    assert.deepEqual(readdirSync(root), [PINNED], "no partial folder left beside it");
    assert.equal(installWolfproof({ root, tag: PINNED, commit, url }).fresh, false, "a second setup changes nothing");

    // No node_modules/wolfproof and no WOLFPROOF_BIN: the review runs the copy setup installed.
    const { out, sorted } = s.review(undefined);
    assert.match(out, new RegExp(`^wolfproof: /wolfproof-review --setup \\(wolfproof ${PINNED.replace(/\./g, "\\.")}\\)$`, "m"));
    assert.doesNotMatch(out, /no scanner findings|^note:/m);
    assert.ok(sorted.scan.ran);
    assert.deepEqual(sorted.findings.map((f) => [f.group, f.check]), [["changed-line", "sast"]]);
  } finally {
    s.done();
  }
});

test("a review with only an earlier setup runs it and says to set up the pinned release", () => {
  const s = setup();
  try {
    const root = setupRoot(s.home);
    installWolfproof({ root, tag: "v0.0.1", ...fakeWolfproofRepo(s.dir, "v0.0.1") });
    const { out, sorted } = s.review(undefined);
    assert.match(out, new RegExp(`^note: wolfproof v0\\.0\\.1 ran, from an earlier /wolfproof-review --setup, but this plugin pins ${PINNED.replace(/\./g, "\\.")}`, "m"));
    assert.ok(sorted.scan.ran);
  } finally {
    s.done();
  }
});

test("setup refuses a tag whose package is another version, and leaves nothing a review would run", () => {
  const s = setup();
  try {
    const root = setupRoot(s.home);
    const { url, commit } = fakeWolfproofRepo(s.dir, "v2.0.0", "1.9.9");
    assert.throws(() => installWolfproof({ root, tag: "v2.0.0", commit, url }), /the tag v2\.0\.0 at .* is wolfproof 1\.9\.9, not 2\.0\.0/);
    assert.deepEqual(readdirSync(root), [], "the partial clone is removed");
    assert.throws(() => installWolfproof({ root, tag: "main", commit, url }), /not a release tag: main/);
    assert.throws(() => installWolfproof({ root, tag: "v2.0.0", commit: "abc1234", url }), /not a full commit id: abc1234/);
    // A folder without the finished marker is not an install.
    mkdirSync(path.join(root, "v3.0.0", "bin"), { recursive: true });
    assert.deepEqual(installedTags(root), []);
    assert.ok(!readdirSync(path.join(root, "v3.0.0")).includes(DONE));
  } finally {
    s.done();
  }
});

test("setup refuses a tag that no longer points to the commit the plugin pins", () => {
  const s = setup();
  try {
    const root = setupRoot(s.home);
    const { url, commit } = fakeWolfproofRepo(s.dir, PINNED);
    // The tag moves to a new commit after the plugin was released with the old one.
    const repo = new URL(url).pathname;
    const g = (...a) => assert.equal(spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: repo }).status, 0);
    writeFileSync(path.join(repo, "bin", "validate.mjs"), "console.log('not the release');\n");
    g("commit", "-qam", "moved");
    g("tag", "-f", PINNED);
    assert.throws(() => installWolfproof({ root, tag: PINNED, commit, url }), new RegExp(`points to [0-9a-f]{40}, not ${commit}, the commit this plugin pins; refusing`));
    assert.deepEqual(readdirSync(root), [], "nothing installed, nothing partial");
    assert.ok(s.review(undefined).out.includes("has not been run"), "and a review does not run it");
  } finally {
    s.done();
  }
});

test("guardPackages reads the guard packages and their commits from wolfproof's package-lock", () => {
  const lock = JSON.stringify({
    packages: {
      "": { name: "wolfproof" },
      "node_modules/@tjwitko/dep-audit-mcp": { version: "1.2.0", resolved: "git+ssh://git@github.com/tjwitko/dep-audit-mcp.git#c4d908c8140903a69befedef2e76554d6d35a948" },
      "node_modules/@tjwitko/dev-only": { version: "0.1.0", dev: true, resolved: "x" },
      "node_modules/yaml": { version: "2.8.1" },
    },
  });
  assert.deepEqual(guardPackages(lock), [{ name: "@tjwitko/dep-audit-mcp", version: "1.2.0", commit: "c4d908c8140903a69befedef2e76554d6d35a948" }]);
});

// ---- a repository you did not write ----------------------------------------------------------------

// A stand-in for wolfproof that leaves a mark when it runs, so a test can tell it never started.
function marking(s) {
  const mark = path.join(s.dir, "ran");
  const bin = path.join(s.tools, "marking.mjs");
  writeFileSync(bin, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(mark)}, "ran");\nawait import(${JSON.stringify(s.gate)});\n`);
  return { bin, ran: () => existsSync(mark), reset: () => rmSync(mark, { force: true }) };
}
const HELD = /^wolfproof did not run: (.*)\. wolfproof runs a repository's code: its tests, CodeQL's build of it when CodeQL is on, the Terraform providers and data "external" programs its configuration names, and its own node_modules\/wolfproof if it has one\. .* Review a repository you did not write in CI, with wolfproof-review's workflow, not here\. There are no scanner findings; the review uses the rulebook alone\. If the repository is yours, or you accept running its code here, run \/wolfproof-review again with --trust\.$/m;
const gitconfig = (s, email) => writeFileSync(path.join(s.home, ".gitconfig"), email === null ? "" : `[user]\n\temail = ${email}\n`);

test("in a repository with no commit by you, wolfproof does not run, and the review says why and what to do", () => {
  const s = setup();
  const m = marking(s);
  try {
    // Yours: it runs.
    assert.ok(s.review(m.bin).sorted.scan.ran);
    assert.ok(m.ran());

    // Someone else's: every commit is by t@example.com, and you are someone else.
    for (const [email, why] of [
      ["you@example.com", "no commit in this branch's history is by you (the user.email in your git config)"],
      // Your address is the whole address, not a part of someone else's.
      ["@example.com", "no commit in this branch's history is by you (the user.email in your git config)"],
      ["t@example.co", "no commit in this branch's history is by you (the user.email in your git config)"],
      [null, "your git config names no user.email, so whether you wrote any of this repository could not be told"],
    ]) {
      m.reset();
      gitconfig(s, email);
      const { out, sorted } = s.review(m.bin);
      assert.equal(HELD.exec(out)?.[1], why, out);
      assert.ok(!m.ran(), `wolfproof ran for ${email}`);
      assert.ok(!sorted.scan.ran);
      assert.doesNotMatch(out, /^wolfproof: /m);
    }

    // --trust runs it anyway, before or after the base branch, which is not taken for its value.
    for (const ARGS of [["HEAD~1", "--trust"], ["--trust", "HEAD~1"]]) {
      m.reset();
      const { out, sorted } = s.review(m.bin, undefined, { ARGS });
      assert.ok(m.ran(), ARGS.join(" "));
      assert.ok(sorted.scan.ran);
      assert.doesNotMatch(out, HELD);
      assert.match(out, /^base: HEAD~1 /m);
    }

    // --trust=<anything> is a usage error, whether the value names a branch or not, and runs nothing.
    for (const ARGS of [["--trust=false"], ["--trust=main"], ["main", "--trust=true"]]) {
      m.reset();
      const r = s.run(m.bin, undefined, { ARGS });
      assert.equal(r.status, 2, ARGS.join(" "));
      assert.match(r.stderr, /^wolfproof-review: --trust takes no value$/m);
      assert.ok(!m.ran(), ARGS.join(" "));
    }
  } finally {
    s.done();
  }
});

test("you are the address in your own git config, in any case, and never the repository's", () => {
  const s = setup();
  const m = marking(s);
  try {
    gitconfig(s, "T@Example.COM");
    assert.ok(s.review(m.bin).sorted.scan.ran, "the same address in other case is you");

    // A repository's own config can name anyone; it does not make you its author.
    gitconfig(s, null);
    s.git("config", "user.email", "t@example.com");
    m.reset();
    assert.equal(HELD.exec(s.review(m.bin).out)?.[1], "your git config names no user.email, so whether you wrote any of this repository could not be told");
    assert.ok(!m.ran());

    // One commit of yours in this branch's history is enough, even under someone else's.
    gitconfig(s, "you@example.com");
    spawnSync("git", ["-c", "user.email=you@example.com", "-c", "user.name=you", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "mine"], { cwd: s.work });
    spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "theirs"], { cwd: s.work });
    m.reset();
    assert.ok(s.review(m.bin).sorted.scan.ran);
    assert.ok(m.ran());

    // A commit of yours on another branch is not in this one's history.
    spawnSync("git", ["switch", "-q", "main"], { cwd: s.work });
    m.reset();
    assert.match(s.review(m.bin, undefined, { ARGS: ["main"] }).out, HELD);
    assert.ok(!m.ran());
  } finally {
    s.done();
  }
});

test("with no wolfproof to run, a repository you did not write gets the usual note and no warning", () => {
  const s = setup();
  try {
    gitconfig(s, "you@example.com");
    const { out } = s.review(undefined);
    assert.match(out, /WOLFPROOF_BIN is not set, and \/wolfproof-review --setup has not been run/);
    assert.doesNotMatch(out, HELD);
    assert.match(s.review(s.gate, undefined, { ARGS: ["main", "--no-scan"] }).out, /^Scan skipped \(--no-scan\)\.$/m);
  } finally {
    s.done();
  }
});

test("--all holds wolfproof the same way in a repository with no commit by you", () => {
  const a = auditRepo();
  try {
    writeFileSync(path.join(a.home, ".gitconfig"), "[user]\n\temail = you@example.com\n");
    const held = a.run(["--all"]);
    assert.equal(held.status, 0, held.stderr);
    assert.match(held.stdout, HELD);
    assert.doesNotMatch(held.stdout, /^findings: /m);
    const trusted = a.run(["--all", "--trust"]);
    assert.equal(trusted.status, 0, trusted.stderr);
    assert.doesNotMatch(trusted.stdout, HELD);
    assert.match(trusted.stdout, /^findings: 2 blocking, 1 advisory/m);
  } finally {
    a.done();
  }
});
