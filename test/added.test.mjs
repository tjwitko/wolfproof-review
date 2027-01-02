// added.mjs: the head's findings compared with the merge base's, and what the summary says of it.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { baseSide, compare, movedLine } from "../plugins/wolfproof-review/scripts/added.mjs";
import { baselineIn, renderSummary, sortFindings } from "../plugins/wolfproof-review/scripts/lib.mjs";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "plugins", "wolfproof-review", "scripts", "review.mjs");

const FILES = ["app.js", "lib.js", "new.js", "old.js", "package.json", "package-lock.json", "Dockerfile"];
const CHECKS = ["sast", "scan_path", "check_auth_posture", "check_dependencies", "authentication", "dockerfile", "code_quality"];
const rec = (id, file, line, more = {}) => ({ id, check: "sast", file, line, blocking: true, known: false, reviewed: false, ...more });
const sast = (file, line, hash, more) => rec(`sast:rule:${file}:${hash}`, file, line, more);
const secret = (file, line) => rec(`secret:key:${file}:${line}`, file, line, { check: "scan_path" });
const dep = (pkg, advisory, more) => rec(`dependencies:npm/${pkg}:${advisory}`, null, null, { check: "check_dependencies", ...more });
// A scan: its records, the texts beside them, and how its checks ended.
const scan = (records, findings = [], more = {}) => ({
  exitCode: 1,
  records,
  findings: findings.map((message) => ({ message })),
  advisories: [],
  summary: CHECKS.map((check) => ({ check, ran: true, crashed: false, couldNotRun: 0, notApplicable: null, ...(more.checks?.[check] || {}) })),
  ...more,
});
const diffOf = (file, ...hunks) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n${hunks.join("")}`;
const insert = (after, n = 1) => `@@ -${after},0 +${after + 1}${n === 1 ? "" : `,${n}`} @@\n${"+x\n".repeat(n)}`;
const replace = (line) => `@@ -${line} +${line} @@\n-a\n+b\n`;
const renamed = (from, to, ...hunks) => `diff --git a/${from} b/${to}\nsimilarity index 90%\nrename from ${from}\nrename to ${to}\n${hunks.length ? `--- a/${from}\n+++ b/${to}\n${hunks.join("")}` : ""}`;

const run = (head, base, diff = "", { ignore = [], review = { status: "ran", posted: 0 }, previous = "" } = {}) => {
  const sorted = sortFindings({ result: head, diff, files: FILES, ignore, meta: { wolfproof: "v1.26.2", head: "abcdef123" } });
  const compared = compare({ head, base, diff, sorted, ignore });
  return { sorted, compared, body: renderSummary(sorted, { review, previous, compared }), states: (compared.entries || []).map((e) => e.state) };
};

test("the same scan on both sides gives no difference", () => {
  const r = scan([sast("app.js", 3, "aa"), sast("app.js", 9, "aa#2"), secret("lib.js", 4), dep("left", "GHSA-1"), dep("left", "GHSA-1")]);
  const { compared, body } = run(r, r, diffOf("new.js", insert(0)));
  assert.deepEqual([...new Set(compared.entries.map((e) => e.state))], ["before"]);
  assert.deepEqual([compared.gone, compared.notCompared], [[], []]);
  assert.match(body, /\*\*no finding added by this change\*\*/);
  assert.match(body, /Already there before this change, elsewhere: 5 blocking finding\(s\)/);
  assert.doesNotMatch(body, /no longer reported|#### Added/);
});

test("a finding is added wherever it is, and an old one on a line the change edits is named apart", () => {
  const head = scan(
    [sast("app.js", 5, "aa"), sast("app.js", 2, "bb"), sast("lib.js", 7, "cc")],
    ["sast: injection — it is bad: app.js:5. Fix it.", "sast: old one: app.js:2.", "sast: shows across files: lib.js:7."]
  );
  const { body, states } = run(head, scan([sast("app.js", 2, "bb")]), diffOf("app.js", replace(2), replace(5)));
  assert.deepEqual(states, ["added", "before", "added"]);
  assert.match(body, /\*\*2 finding\(s\) added by this change, 2 blocking\*\*/);
  const [added, old] = body.split("#### Already there before this change, on lines it touches (1)");
  assert.match(added, /#### Added by this change \(2\)\n\n- \*\*blocking\*\* · \*\*sast\*\*: injection — it is bad: app\.js:5\. Fix it\. — `app\.js:5`\n- \*\*blocking\*\* · \*\*sast\*\*: shows across files: lib\.js:7\. — `lib\.js:7` \(not on a line this change touches\)\n/);
  assert.doesNotMatch(added, /old one/);
  assert.match(old, /^\n\n- \*\*blocking\*\* · \*\*sast\*\*: old one: app\.js:2\. — `app\.js:2`\n/);
});

test("a renamed file's findings are the same findings, also when two files change names", () => {
  const head = scan([sast("new.js", 4, "aa"), sast("lib.js", 1, "bb"), sast("app.js", 1, "cc")]);
  const base = scan([sast("old.js", 4, "aa"), sast("app.js", 1, "bb"), sast("lib.js", 1, "cc")]);
  const diff = renamed("old.js", "new.js") + renamed("app.js", "lib.js") + renamed("lib.js", "app.js");
  const r = run(head, base, diff);
  assert.deepEqual([r.states, r.compared.gone], [["before", "before", "before"], []]);
  // Without the rename they are other findings.
  assert.deepEqual(run(head, base, "").states, ["added", "added", "added"]);
});

test("a rename touches the file in an ID, not a rule or a route spelled like it", () => {
  const id = (file) => rec(`authentication:GET /x:${file}`, file, 3, { check: "authentication" });
  const rule = (file) => rec(`sast:old.js:${file}:aa`, file, 1);
  const patch = (a, b) => rec(`quality:patch:${a}:${b}`, a, null, { check: "code_quality" });
  const r = run(scan([id("new.js"), rule("new.js"), patch("app.js", "new.js")]), scan([id("old.js"), rule("old.js"), patch("app.js", "old.js")]), renamed("old.js", "new.js"));
  assert.deepEqual(r.states, ["before", "before", "before"]);
});

test("identical lines are counted, and the new one is named when the diff tells it apart", () => {
  const three = scan([sast("app.js", 2, "aa"), sast("app.js", 5, "aa#2"), sast("app.js", 9, "aa#3")]);
  const two = scan([sast("app.js", 1, "aa"), sast("app.js", 8, "aa#2")]);
  const told = run(three, two, diffOf("app.js", insert(4)));
  assert.deepEqual(told.compared.entries.map((e) => [e.state, e.places[0].line]), [["before", 2], ["added", 5], ["before", 9]]);
  // None of them, or two, on a changed line: all three places, and one of them is the new one.
  for (const diff of ["", diffOf("app.js", insert(1), replace(9))]) {
    const r = run(three, two, diff);
    assert.deepEqual(r.compared.entries.map((e) => [e.state, e.count, e.places.length]), [["added", 1, 3], ["before", 2, 3]]);
    assert.match(r.body, /\*\*1 finding\(s\) added by this change, 1 blocking\*\*/);
    assert.match(r.body, /`app\.js:2`, `app\.js:5`, `app\.js:9`, `sast:rule:app\.js:aa` \(1 of these 3, on identical lines\)/);
    assert.match(r.body, /elsewhere: 2 blocking/);
  }
  // A number at the end that no plain ID goes with is part of a name.
  assert.deepEqual(run(scan([sast("app.js", 1, "x#2")]), scan([sast("app.js", 1, "x")])).states, ["added"]);
});

test("an ID that repeats, as one advisory in two lockfiles does, is counted too", () => {
  const r = run(scan([dep("left", "GHSA-1"), dep("left", "GHSA-1")]), scan([dep("left", "GHSA-1")]));
  assert.deepEqual(r.compared.entries.map((e) => [e.state, e.count]), [["added", 1], ["before", 1]]);
});

test("a secret's line is followed through the change, and one on a rewritten line is added", () => {
  const diff = diffOf("app.js", insert(2, 3), replace(20).replace("+20", "+23"));
  const r = run(scan([secret("app.js", 1), secret("app.js", 13), secret("app.js", 23), secret("app.js", 3)]), scan([secret("app.js", 1), secret("app.js", 10), secret("app.js", 20)]), diff);
  assert.deepEqual(r.states, ["before", "before", "added", "added"]);
  // Rewritten in its place, and on the line just before one that was put in.
  assert.deepEqual(run(scan([secret("app.js", 5), secret("app.js", 8)]), scan([secret("app.js", 5), secret("app.js", 8)]), diffOf("app.js", replace(5), insert(8))).states, ["added", "before"]);
  // Renamed at the same time.
  const moved = renamed("old.js", "new.js", insert(0, 2));
  assert.deepEqual(run(scan([secret("new.js", 7)]), scan([secret("old.js", 5)]), moved).states, ["before"]);
});

test("old lines through a diff: with context lines, a deleted file, a quoted name, and a hunk cut short", () => {
  const { edits } = baseSide("diff --git a/app.js b/app.js\n--- a/app.js\n+++ b/app.js\n@@ -3,5 +3,6 @@\n a\n-b\n+b1\n+b2\n c\n--- d\n+++ d\n e\n\\ No newline at end of file\n");
  assert.deepEqual([2, 3, 4, 5, 6, 7, 8].map((l) => movedLine(edits.get("app.js"), l)), [2, 3, null, 6, null, 8, 9]);
  const gone = baseSide("diff --git a/old.js b/old.js\ndeleted file mode 100644\n--- a/old.js\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-a\n-b\n");
  assert.deepEqual([1, 2].map((l) => movedLine(gone.edits.get("old.js"), l)), [null, null]);
  assert.deepEqual([...baseSide('diff --git "a/\\303\\251.js" b/e.js\nrename from "\\303\\251.js"\nrename to e.js\n').renames], [["é.js", "e.js"]]);
  const cut = baseSide(`${diffOf("app.js", "@@ -1,5 +1,5 @@\n-a\n")}${diffOf("lib.js", insert(1))}`);
  assert.equal(movedLine(cut.edits.get("lib.js"), 2), 3);
  assert.equal(movedLine(undefined, 4), 4);
});

test("a finding that blocks now and did not before is listed as that", () => {
  for (const [was, said] of [[{ blocking: false }, "an advisory before this change"], [{ known: true }, "set aside as known before this change"], [{ reviewed: true }, "set aside as reviewed before this change"]]) {
    const r = run(scan([sast("app.js", 3, "aa")]), scan([sast("app.js", 3, "aa", was)]));
    assert.deepEqual(r.states, ["worse"]);
    assert.match(r.body, /no finding added by this change, and 1 that blocks now and did not before/);
    assert.match(r.body, new RegExp(`#### Blocks now, did not before this change \\(1\\)\\n\\n- \\*\\*blocking\\*\\*.*${said}`));
  }
  // One of two identical ones is gone, and the one left was the blocking one.
  assert.deepEqual(run(scan([sast("app.js", 3, "aa")]), scan([sast("app.js", 3, "aa", { reviewed: true }), sast("app.js", 5, "aa#2")])).states, ["before"]);
  // Among identical lines: one more, and one of the two that were set aside blocks.
  const mixed = run(scan([sast("app.js", 1, "aa"), sast("app.js", 2, "aa#2"), sast("app.js", 3, "aa#3", { known: true })]), scan([sast("app.js", 1, "aa", { known: true }), sast("app.js", 2, "aa#2", { known: true })]));
  assert.deepEqual(mixed.compared.entries.map((e) => [e.state, e.count, e.as]), [["added", 1, "blocking"], ["worse", 1, "blocking"]]);
});

test("a finding that blocked before and does not now is listed by name, whatever set it aside", () => {
  for (const [now, said] of [[{ blocking: false }, "advisory"], [{ known: true }, "known, set aside"], [{ reviewed: true }, "reviewed, set aside"]]) {
    const r = run(scan([sast("app.js", 3, "aa", now)]), scan([sast("app.js", 3, "aa")]), diffOf("lib.js", insert(0)));
    assert.deepEqual([r.states, r.compared.gone], [["lighter"], []]);
    assert.match(r.body, /\*\*no finding added by this change, and 1 that blocked before and does not now\*\*/);
    assert.match(r.body, new RegExp(`#### Blocked before this change, does not now \\(1\\)\\n\\n- ${said} · \\*\\*sast\\*\\* — \`app\\.js:3\``));
    // It is listed once, and not among the old ones, also on a line the change touches.
    assert.doesNotMatch(r.body, /Already there|advisory note/);
    assert.doesNotMatch(run(scan([sast("app.js", 3, "aa", now)]), scan([sast("app.js", 3, "aa")]), diffOf("app.js", replace(3))).body, /Already there/);
    // As it was before: nothing to say.
    const same = scan([sast("app.js", 3, "aa", now)]);
    assert.doesNotMatch(run(same, same).body, /does not now/);
  }
  // From one way of being set aside to another: it did not block before either.
  assert.deepEqual(run(scan([sast("app.js", 3, "aa", { known: true })]), scan([sast("app.js", 3, "aa", { blocking: false })])).states, ["before"]);
});

test("among identical lines, those that no longer block are counted, and one that is gone is not counted twice", () => {
  const line = (n, more) => sast("app.js", n, n === 1 ? "aa" : `aa#${n}`, more);
  for (const aside of [{ blocking: false }, { known: true }, { reviewed: true }]) {
    const three = scan([line(1), line(2), line(3)]);
    const one = run(scan([line(1), line(2, aside), line(3)]), three);
    assert.deepEqual([one.states, one.compared.entries[1].places[0].line, one.compared.gone], [["before", "lighter", "before"], 2, []]);
    assert.deepEqual(run(scan([line(1, aside), line(2, aside), line(3, aside)]), three).states, ["lighter", "lighter", "lighter"]);
    // One was set aside already: the other is named, whichever comes first.
    assert.deepEqual(run(scan([line(1, aside), line(2, aside)]), scan([line(1, aside), line(2)])).states, ["before", "lighter"]);
    assert.deepEqual(run(scan([line(1, aside), line(2, aside)]), scan([line(1), line(2, aside)])).states, ["lighter", "before"]);
    // One of two is gone, which can be the one that blocked; with both blocking before, the one left is set aside.
    const left = run(scan([line(1, aside)]), scan([line(1, aside), line(2)]));
    assert.deepEqual([left.states, left.compared.gone], [["before"], [{ check: "sast", count: 1 }]]);
    const both = run(scan([line(1, aside)]), scan([line(1), line(2)]));
    assert.deepEqual([both.states, both.compared.gone], [["lighter"], [{ check: "sast", count: 1 }]]);
    // One more, and the diff tells which: the two that were there are set aside.
    const told = run(scan([line(1, aside), line(2), line(3, aside)]), scan([line(1), line(2)]), diffOf("app.js", insert(1)));
    assert.deepEqual(told.states, ["lighter", "added", "lighter"]);
    // One more, and it does not: every place is named, with how many of them.
    const untold = run(scan([line(1, aside), line(2), line(3, aside)]), scan([line(1), line(2)]));
    const as = aside.known ? "known" : aside.reviewed ? "reviewed" : "advisory";
    assert.deepEqual(untold.compared.entries.map((e) => [e.state, e.count, e.as, e.places.length]), [["added", 1, as, 3], ["lighter", 1, as, 3], ["before", 1, "blocking", 3]]);
    assert.match(untold.body, /and 1 that blocked before and does not now/);
  }
});

test("one the change adds and sets aside itself is listed, and says so", () => {
  const { body } = run(scan([sast("app.js", 3, "aa", { reviewed: true })]), scan([]));
  assert.match(body, /\*\*1 finding\(s\) added by this change, 0 blocking\*\*/);
  assert.match(body, /- reviewed, set aside · \*\*sast\*\* — `app\.js:3`, `sast:rule:app\.js:aa`/);
  // One that was set aside already is not brought up again.
  const before = scan([sast("app.js", 3, "aa", { reviewed: true })]);
  assert.doesNotMatch(run(before, before, diffOf("app.js", replace(3))).body, /Already there/);
});

test("a check that did not finish at the base: its findings stay where the lines put them, and the summary says why", () => {
  const head = scan([sast("app.js", 2, "aa"), secret("lib.js", 1)], ["sast: injection: app.js:2.", "scan_path: lib.js: 1 hardcoded credential(s) — line 1 (key)."]);
  for (const [sastRow, why] of [[{ couldNotRun: 1 }, "did not finish"], [{ crashed: true }, "crashed"], [{ ran: false }, "did not run"], [{ check: "other" }, "is not in that scan"]]) {
    const { body, states } = run(head, scan([], [], { checks: { sast: sastRow } }), diffOf("app.js", replace(2)));
    assert.deepEqual(states, ["unknown", "added"]);
    assert.ok(body.includes(`> Not compared with the commit this change started from: sast (there: ${why}). Findings of this check are sorted by the lines this change touches.`), body);
    assert.match(body, /#### On this change, not compared \(1\)\n\n- \*\*blocking\*\* · \*\*sast\*\*: injection: app\.js:2\. — `app\.js:2`/);
    assert.match(body, /1 on this change that could not be compared, 1 blocking/);
  }
  // Nothing to examine at the base is a finished check.
  assert.deepEqual(run(head, scan([], [], { checks: { sast: { ran: false, notApplicable: "no source files" } } })).states, ["added", "added"]);
});

test("a file the base's scan did not read is not compared", () => {
  const head = scan([sast("new.js", 2, "aa"), sast("lib/a.js", 3, "bb"), sast("app.js", 1, "cc")], ["sast: one: new.js:2."]);
  const base = scan([], [], { skippedFiles: [{ file: "old.js", why: "too large" }], unreadDirectories: [{ dir: "lib" }] });
  const { states, body } = run(head, base, renamed("old.js", "new.js"));
  assert.deepEqual(states, ["unknown", "unknown", "added"]);
  assert.match(body, /sast \(there: a file was not read\)/);
});

test("whether the base's scan read a file goes by the name the file had there", () => {
  const unreadLib = scan([], [], { unreadDirectories: [{ dir: "lib" }] });
  // Out of a folder that was not read, into one, and from one such folder to another place in it.
  const head = scan([sast("src/a.js", 2, "aa"), sast("lib/b.js", 2, "bb"), sast("lib/d.js", 2, "dd"), sast("lib/new.js", 2, "ee")]);
  const r = run(head, unreadLib, renamed("lib/a.js", "src/a.js") + renamed("src/b.js", "lib/b.js") + renamed("lib/c.js", "lib/d.js"));
  assert.deepEqual(r.states, ["unknown", "added", "unknown", "unknown"]);
  // What was there is found again where it went, and a folder's name is no beginning of another's.
  const moved = run(scan([sast("lib/b.js", 2, "bb")]), scan([sast("src/b.js", 2, "bb")], [], { unreadDirectories: [{ dir: "lib" }] }), renamed("src/b.js", "lib/b.js"));
  assert.deepEqual([moved.states, moved.compared.gone], [["before"], []]);
  assert.deepEqual(run(scan([sast("src/a.js", 2, "aa")]), unreadLib, renamed("library/a.js", "src/a.js")).states, ["added"]);
  // One file that was not read: by its old name, also when another file has that name now.
  const skipped = scan([], [], { skippedFiles: [{ file: "old.js", why: "too large" }] });
  assert.deepEqual(run(scan([sast("new.js", 2, "aa"), sast("old.js", 2, "bb")]), skipped, renamed("old.js", "new.js") + renamed("app.js", "old.js")).states, ["unknown", "added"]);
});

test("with no result to compare with, the summary is today's with one line more", () => {
  const head = scan([sast("app.js", 2, "aa")], ["sast: injection: app.js:2."]);
  const diff = diffOf("app.js", replace(2));
  const sorted = sortFindings({ result: head, diff, files: FILES, meta: { wolfproof: "v1.26.2" } });
  const today = renderSummary(sorted, {});
  const old = { exitCode: 1, findings: [], summary: [] };
  for (const [base, why] of [[null, "the scan of the base gave no result to use"], [{ ...scan([]), error: "x" }, "the scan of the base stopped early"], [old, "the scan of the base gives no finding an ID"]]) {
    const compared = compare({ head, base, diff, sorted });
    assert.deepEqual(compared, { status: "not-compared", why });
    const line = `> Not compared with the commit this change started from: ${why}. The findings are sorted by the lines this change touches.\n\n`;
    const body = renderSummary(sorted, { compared });
    assert.ok(body.includes(line));
    assert.equal(body.replace(line, ""), today);
  }
  assert.equal(compare({ head: null, base: scan([]), diff, sorted }).status, "not-compared");
});

test("a finding that moved with its code says where from, and one of another rule does not", () => {
  const r = run(scan([sast("new.js", 4, "aa"), sast("new.js", 5, "bb")]), scan([sast("lib.js", 9, "aa"), sast("lib.js", 10, "cc")]));
  assert.deepEqual(r.compared.entries.map((e) => e.movedFrom), ["lib.js", undefined]);
  assert.match(r.body, /may have moved from `lib\.js`/);
  // One left, two came: one of them may have moved.
  const two = run(scan([sast("new.js", 4, "aa"), sast("app.js", 4, "aa")]), scan([sast("lib.js", 9, "aa")]));
  assert.deepEqual(two.compared.entries.map((e) => e.movedFrom), ["lib.js", undefined]);
  assert.equal(run(scan([secret("new.js", 4)]), scan([secret("lib.js", 9)])).compared.entries[0].movedFrom, "lib.js");
});

test("what is no longer reported is counted, for checks that finished on both sides and files that were read", () => {
  const base = scan([sast("app.js", 1, "aa"), sast("lib.js", 1, "bb"), secret("app.js", 4), dep("left", "GHSA-1")]);
  const r = run(scan([], [], { checks: { scan_path: { couldNotRun: 1 } }, skippedFiles: [{ file: "lib.js" }] }), base);
  assert.deepEqual(r.compared.gone, [{ check: "sast", count: 1 }, { check: "check_dependencies", count: 1 }]);
  assert.match(r.body, /^2 finding\(s\) from before this change are no longer reported \(sast: 1, check_dependencies: 1\)\.$/m);
});

test("paths left out are left out on both sides, by the name a file has now", () => {
  const r = run(scan([sast("app.js", 1, "aa"), sast("new.js", 1, "bb")]), scan([sast("old.js", 1, "bb"), sast("lib.js", 1, "cc")]), renamed("old.js", "new.js"), { ignore: ["app.js", "old.js", "lib.js"] });
  assert.deepEqual([r.states, r.compared.gone], [["before"], []]);
});

test("a text is shown only with a record it can be told to belong to", () => {
  // Two texts on one line and two records: no one can say which is whose, so the IDs are shown.
  const both = ["sast: injection: app.js:2.", "sast: SSRF: app.js:2."];
  const pairOf = [sast("app.js", 2, "aa"), rec("sast:other:app.js:aa", "app.js", 2)];
  const r = run(scan(pairOf, both), scan([]));
  assert.deepEqual([r.compared.entries.map((e) => e.text), r.compared.rest], [[null, null], []]);
  assert.match(r.body, /- \*\*blocking\*\* · \*\*sast\*\* — `app\.js:2`, `sast:rule:app\.js:aa`, `app\.js:2`, `sast:other:app\.js:aa`/);
  // One record for the two: one of them has no ID, and neither is dropped.
  assert.equal(run(scan(pairOf.slice(0, 1), both), scan([])).compared.rest.length, 2);
  // No text at all for a record, and no record for a text.
  const none = run(scan([sast("app.js", 2, "aa")], ["build: it failed in lib.js"]), scan([]));
  assert.equal(none.compared.entries[0].text, null);
  assert.match(none.body, /\*\*Not compared, and not on lines this change touches: 1 blocking finding\(s\)\.\*\*/);
  assert.equal(none.compared.rest.length, 1);
});

test("a text for several findings names the ones it is listed for", () => {
  const places = scan([sast("app.js", 2, "aa"), sast("lib.js", 3, "bb"), sast("new.js", 4, "cc")], ["sast: injection: app.js:2, lib.js:3, new.js:4. Fix."]);
  const r = run(places, scan([sast("app.js", 2, "aa")]));
  assert.match(r.body, /#### Added by this change \(2\)\n\n- \*\*blocking\*\* · \*\*sast\*\*: injection: app\.js:2, lib\.js:3, new\.js:4\. Fix\. — of these, `lib\.js:3`, `new\.js:4` \(not on a line this change touches\)\n/);
  assert.deepEqual(r.compared.rest, []);
  // A package with two advisories, one of them new: the package line has both, the ID says which.
  const pkg = "check_dependencies: npm/left@1.0.0: 2 advisories — GHSA-1 (CVSS 9): a; GHSA-12: b. Fixed in 2.0.0.";
  const d = run(scan([dep("left", "GHSA-1"), dep("left", "GHSA-12")], [pkg]), scan([dep("left", "GHSA-1")]), diffOf("package-lock.json", replace(1)));
  assert.match(d.body, /\*\*1 finding\(s\) added by this change, 1 blocking\*\*/);
  assert.match(d.body, /npm\/left@\u200b1\.0\.0: 2 advisories .* — of these, `dependencies:npm\/left:GHSA-12`\n/);
  assert.doesNotMatch(d.body, /On this change, not compared/);
  // One advisory's name can begin another's: each goes with its own package line.
  const line = (version, advisory) => `check_dependencies: npm/left@${version}: 1 advisory — ${advisory}. Fixed in 3.0.0.`;
  const apart = run(scan([dep("left", "GHSA-1"), dep("left", "GHSA-12")], [line("1.0.0", "GHSA-12"), line("2.0.0", "GHSA-1")]), scan([]));
  assert.deepEqual(apart.compared.entries.map((e) => e.text?.message), [line("2.0.0", "GHSA-1"), line("1.0.0", "GHSA-12")]);
  // With a file and no line, the ID still says which of the two it is.
  const inFile = (advisory) => dep("left", advisory, { file: "package.json" });
  assert.match(run(scan([inFile("GHSA-1"), inFile("GHSA-12")], [pkg.replace(":", ": npm/left@1.0.0 in package.json, no lockfile:")]), scan([inFile("GHSA-1")])).body, /of these, `dependencies:npm\/left:GHSA-12`/);
  // A manifest without a lockfile is not the package line that names the manifest.
  const un = rec("dependencies:unlocked:package.json", "package.json", null, { check: "check_dependencies" });
  const lockless = run(scan([un, dep("left", "GHSA-1", { file: "package.json" })], ["check_dependencies: npm/left@1.0.0 in package.json, no lockfile: 1 advisory — GHSA-1. Fixed.", "check_dependencies: 1 package.json file(s) have no lockfile:\n  - package.json"]), scan([]));
  assert.deepEqual(lockless.compared.entries.map((e) => e.text?.message.slice(0, 25)), ["check_dependencies: 1 pack", "check_dependencies: npm/l"].map((s) => s.slice(0, 25)));
});

test("many identical texts and records pair in a moment", () => {
  const n = 3000;
  const head = scan(Array.from({ length: n }, (_, i) => sast("app.js", i + 1, `h${i}`, { check: "check_auth_posture" })), Array(n).fill("workload identity: app.js: a password."));
  const start = Date.now();
  const r = run(head, scan([]));
  assert.equal(r.compared.rest.length, 0);
  assert.match(r.body, /#### Added by this change \(3000\)\n\n- .*\+2980 more/);
  assert.ok(Date.now() - start < 10000, `${Date.now() - start} ms`);
});

test("names from the project cannot close the summary's markup or ping anyone", () => {
  const evil = "a`</details>\n@someone.js";
  const { body } = run(scan([sast(evil, 1, "aa"), rec("x:<b>@team", null, null, { check: "<i>@team" })]), scan([sast("lib.js", 1, "aa")]));
  assert.doesNotMatch(body, /\n@someone|<i>|[^`:]@team/);
});

test("records of another shape are left out, not read", () => {
  const r = run(scan([null, 3, { id: 4, check: "sast" }, { id: "x", check: "sast", file: 3 }, { id: "x", check: "sast", file: "a", line: "1" }, sast("app.js", 1, "aa")]), scan([{}]));
  assert.deepEqual(r.states, ["added"]);
});

test("with no model's review, old findings in the files the change touches are listed too", () => {
  const r = [scan([sast("app.js", 9, "aa"), sast("lib.js", 1, "bb")]), scan([sast("app.js", 9, "aa"), sast("lib.js", 1, "bb")]), diffOf("app.js", insert(20))];
  assert.match(run(...r, { review: { status: "no-key" } }).body, /in files it touches: 1 finding\(s\)<\/summary>\n\n- \*\*blocking\*\* · \*\*sast\*\* — `app\.js:9`/);
  assert.doesNotMatch(run(...r).body, /in files it touches/);
});

test("the count kept for the next review is the same with a comparison, which says nothing of an earlier one", () => {
  const head = scan([sast("lib.js", 1, "aa"), sast("lib.js", 2, "bb")], ["sast: one: lib.js:1.", "sast: two: lib.js:2."]);
  const diff = diffOf("app.js", insert(1));
  const sorted = sortFindings({ result: head, diff, files: FILES, meta: { wolfproof: "v1.26.2" } });
  const previous = renderSummary(sorted, {}).replace(/outside 2/, "outside 1");
  const { body } = run(head, scan([sast("lib.js", 1, "aa")]), diff, { previous });
  assert.deepEqual(baselineIn(body), baselineIn(renderSummary(sorted, { previous })));
  assert.doesNotMatch(body, /at an earlier review/);
});

test("the commands: sort writes the comparison beside a sorted.json that stays the same, and summary shows it", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "added-test-"));
  try {
    const f = (name) => path.join(dir, name);
    const write = (name, v) => writeFileSync(f(name), typeof v === "string" ? v : JSON.stringify(v));
    write("result.json", scan([sast("app.js", 2, "aa")], ["sast: injection: app.js:2."]));
    write("base.json", scan([]));
    write("diff.patch", diffOf("app.js", replace(2)));
    write("files.txt", FILES.join("\0") + "\0");
    const cli = (...args) => execFileSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { PATH: process.env.PATH } });
    const sort = (out, ...more) => cli("sort", "--result", f("result.json"), "--diff", f("diff.patch"), "--files", f("files.txt"), "--out", f(out), ...more);
    sort("plain.json");
    assert.match(sort("sorted.json", "--added", f("added.json"), "--base-result", f("base.json")), /compared with the base: 1 added, 0 blocking now, 0 not blocking any more, 0 there before, 0 not compared/);
    assert.equal(readFileSync(f("sorted.json"), "utf8"), readFileSync(f("plain.json"), "utf8"));
    assert.match(cli("summary", "--sorted", f("sorted.json"), "--added", f("added.json"), "--status", "no-key"), /#### Added by this change \(1\)/);
    assert.match(cli("summary", "--sorted", f("sorted.json"), "--status", "no-key"), /#### On this change \(1\)/);
    assert.match(sort("sorted.json", "--added", f("added.json")), /not compared with the base: the scan of the base gave no result to use/);
    // A result nobody can compare stops the comparison, not the sort.
    write("base.json", { ...scan([]), skippedFiles: 7 });
    assert.match(sort("sorted.json", "--added", f("added.json"), "--base-result", f("base.json")), /not compared with the base: the comparison failed/);
    assert.match(cli("summary", "--sorted", f("sorted.json"), "--added", f("added.json"), "--status", "no-key"), /> Not compared .*: the comparison failed\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
