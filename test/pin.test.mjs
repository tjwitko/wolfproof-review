// scripts/pin-wolfproof.mjs: the edits that move the reviewer to a new wolfproof release.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { FILES, actionOutputs, changedPaths, notAtMain, pinEdits, sourceEdit, tagCommit } from "../scripts/pin-wolfproof.mjs";

const read = (k) => readFileSync(new URL(`../${FILES[k]}`, import.meta.url), "utf8");
const files = () => ({ workflow: read("workflow"), readme: read("readme"), plugin: read("plugin") });
const env = (text, name) => new RegExp(`^ {2}${name}: (\\S+)$`, "m").exec(text)[1];

test("a pin moves every wolfproof reference and the reviewer's own version one patch up", () => {
  const f = files();
  const prev = env(f.workflow, "WOLFPROOF_VERSION");
  const [maj, min, pat] = JSON.parse(f.plugin).version.split(".").map(Number);
  const plan = pinEdits(f, "v9.8.7");
  assert.deepEqual(plan.problems, []);
  assert.equal(plan.prev, prev);
  assert.equal(plan.reviewNext, `v${maj}.${min}.${pat + 1}`);

  const { workflow, readme, plugin } = plan.out;
  assert.equal(env(workflow, "WOLFPROOF_VERSION"), "v9.8.7");
  assert.equal(env(workflow, "REVIEW_VERSION"), plan.reviewNext);
  assert.deepEqual([...workflow.matchAll(/uses: tjwitko\/wolfproof(?:\/[^@\s]*)?@(\S+)/g)].map((m) => m[1]), ["v9.8.7", "v9.8.7", "v9.8.7", "v9.8.7"]);
  assert.equal(JSON.parse(plugin).version, plan.reviewNext.slice(1));
  assert.ok(readme.includes("github:tjwitko/wolfproof#v9.8.7"));
  assert.ok(readme.includes(`review.yml@${plan.reviewNext}`));
  for (const text of [workflow, readme]) assert.ok(!text.includes(prev), "the old wolfproof version is gone");
  // Only version strings move.
  const shape = (t) => t.replace(/v?\d+\.\d+\.\d+/g, "V");
  assert.equal(shape(workflow), shape(f.workflow));
  assert.equal(shape(readme), shape(f.readme));
  assert.equal(shape(plugin), shape(f.plugin));
});

test("a pin stops when the files are not in the shape it expects", () => {
  const f = files();
  const prev = env(f.workflow, "WOLFPROOF_VERSION");
  const oneLine = { ...f, workflow: f.workflow.replace(`uses: tjwitko/wolfproof@${prev}`, "uses: tjwitko/wolfproof@main") };
  assert.match(pinEdits(oneLine, "v9.8.7").problems.join("\n"), /3 tjwitko\/wolfproof uses: lines at .*, not 4/);
  const noInstall = { ...f, readme: f.readme.replaceAll(`#${prev}`, "#main").replaceAll(`--branch ${prev}`, "--branch main") };
  assert.match(pinEdits(noInstall, "v9.8.7").problems.join("\n"), /README\.md has no wolfproof install line/);
  assert.match(pinEdits(f, "latest").problems.join("\n"), /latest is not a version/);
});

test("actionOutputs reads an Action's declared outputs", () => {
  const yml = "name: x\ninputs:\n  project:\n    default: .\noutputs:\n  outcome:\n    description: a\n    value: b\n\n  result:\n    value: c\nruns:\n  using: composite\n";
  assert.deepEqual(actionOutputs(yml), ["outcome", "result"]);
  assert.deepEqual(actionOutputs("name: x\nruns:\n  using: node20\n"), []);
});

test("changedPaths keeps every character of every path, the first included", () => {
  assert.deepEqual(changedPaths(" M .github/workflows/review.yml\0 M README.md\0?? new file.txt\0"), [".github/workflows/review.yml", "README.md", "new file.txt"]);
  assert.deepEqual(changedPaths("R  b.md\0a.md\0 M c.md\0"), ["b.md", "c.md"]);
  // A rename in the worktree column, as after `git add -N`: the original path is not an entry.
  assert.deepEqual(changedPaths(" R NEW.md\0README.md\0"), ["NEW.md"]);
  assert.deepEqual(changedPaths(" C copy.md\0orig.md\0 M c.md\0"), ["copy.md", "c.md"]);
  assert.deepEqual(changedPaths(""), []);
});

// On 2026-11-27 the shared checkout was on a branch merged a week before, six commits behind main.
// The tree was clean, so the script read the reviewer's version from that branch (0.3.1, where main
// had 0.3.3), committed a pin to 0.3.2 there, and stopped only because the push to main was refused.
test("a pin is made only from HEAD at origin/main", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pin-main-"));
  try {
    const run = (cwd, ...a) => execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const commit = (cwd, text) => {
      writeFileSync(path.join(cwd, "f.txt"), text);
      run(cwd, "add", "f.txt");
      run(cwd, "commit", "-qm", text);
    };
    run(dir, "init", "-q", "--bare", "origin.git");
    run(dir, "clone", "-q", "origin.git", "work");
    const work = path.join(dir, "work");
    commit(work, "one");
    run(work, "push", "-q", "origin", "HEAD:main");
    const git = (...a) => run(work, ...a);

    assert.equal(notAtMain(git), null, "on main, level with origin");
    run(work, "switch", "-q", "--detach", "origin/main");
    assert.equal(notAtMain(git), null, "a detached HEAD at origin/main, as in a worktree");

    run(work, "switch", "-q", "-c", "docs/old", "origin/main");
    commit(work, "two");
    assert.match(notAtMain(git), /^HEAD is not origin\/main \(on docs\/old at [0-9a-f]{7}, origin\/main is [0-9a-f]{7}\)/, "a branch with a commit main does not have");

    // Main moves on GitHub; this checkout's main and its origin/main are behind until a fetch.
    run(work, "switch", "-q", "main");
    run(dir, "clone", "-q", "origin.git", "other");
    commit(path.join(dir, "other"), "three");
    run(path.join(dir, "other"), "push", "-q", "origin", "HEAD:main");
    assert.match(notAtMain(git), /^HEAD is not origin\/main \(on main at /, "main behind GitHub's, seen after the fetch");
    run(work, "merge", "-q", "--ff-only", "origin/main");
    assert.equal(notAtMain(git), null, "main brought level");

    run(work, "remote", "set-url", "origin", path.join(dir, "gone.git"));
    assert.match(notAtMain(git), /^could not fetch origin's main/, "an origin that cannot be reached is not taken for current");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a pin records the commit the new tag points to, beside the tag", () => {
  const A = "2bcea48bfad6cc3a6fddb86f6fc0b23d072399a5";
  const C = "5eede076070986879dd7a8c15d927a4eb6c0871b";
  // An annotated tag: the peeled line is the commit. A lightweight one has only its own line.
  assert.equal(tagCommit(`${A}\trefs/tags/v1.21.1\n${C}\trefs/tags/v1.21.1^{}\n`, "v1.21.1"), C);
  assert.equal(tagCommit(`${C}\trefs/tags/v1.21.1\n`, "v1.21.1"), C);
  assert.equal(tagCommit("", "v1.21.1"), null);
  assert.equal(tagCommit(`${C}\trefs/tags/v1.21.10\n`, "v1.21.1"), null);

  const source = read("source");
  const out = sourceEdit(source, "v9.9.9", C.replace(/5/g, "6"));
  assert.equal(JSON.parse(out).tag, "v9.9.9");
  assert.equal(JSON.parse(out).commit, C.replace(/5/g, "6"));
  assert.equal(out.split("\n").length, source.split("\n").length, "the layout is kept");
  assert.throws(() => sourceEdit('{ "tag": "v1.0.0" }', "v2.0.0", C), /no commit field/);
});
