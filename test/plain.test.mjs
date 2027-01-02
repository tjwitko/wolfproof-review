import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { compare } from "../plugins/wolfproof-review/scripts/added.mjs";
import { code, plain, plainOutsideCode, renderSummary, sortFindings } from "../plugins/wolfproof-review/scripts/lib.mjs";
import { commentBody, safe, safeOutsideCode } from "../plugins/wolfproof-review/scripts/skills.mjs";

// The texts are data, so the same list can be put through GitHub's own renderer.
const TEXTS = JSON.parse(readFileSync(new URL("fixtures/plain-text.json", import.meta.url), "utf8"));

/** Markdown in pieces, as CommonMark reads it: an escaped character, a code span, or any other character. */
function pieces(md) {
  const out = [];
  for (let i = 0; i < md.length; ) {
    if (md[i] === "\\" && /[!-/:-@[-`{-~]/.test(md[i + 1] || "")) {
      out.push({ kind: "escaped", text: md[i + 1] });
      i += 2;
    } else if (md[i] === "`") {
      const run = /^`+/.exec(md.slice(i))[0];
      const end = [...md.slice(i + run.length).matchAll(/`+/g)].find((m) => m[0] === run);
      const inside = end && md.slice(i + run.length, i + run.length + end.index);
      if (!end || /[\r\n]/.test(inside)) {
        out.push({ kind: "char", text: run });
        i += run.length;
      } else {
        out.push({ kind: "code", text: inside.replace(/^ (.*`.*) $/, "$1") });
        i += 2 * run.length + inside.length;
      }
    } else out.push({ kind: "char", text: md[i++] });
  }
  return out;
}

/** What Markdown or GitHub would still act on. An escaped character is `\u0001` to Markdown, and itself to GitHub. */
function live(md) {
  const parts = pieces(md);
  const markdown = parts.map((p) => (p.kind === "char" ? p.text : "\u0001")).join("");
  const shown = entities(parts.map((p) => (p.kind === "code" ? "\u0001" : p.text)).join(""));
  const found = [];
  const look = (text, name, re) => re.test(text) && found.push(name);
  look(markdown, "syntax", /[\\`*[\]!~|<]|(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/);
  look(markdown, "start of a line", /^ {0,3}(?:[-+=>#]|\d{1,9}[.)](?:\s|$))|^(?: {4}|\t)/m);
  look(markdown, "address", /(?:https?|ftp):\/\/|(?<![A-Za-z0-9])www\./i);
  look(markdown, "entity", /&(?!(?:amp|lt);)[#A-Za-z]/);
  look(shown, "mention or e-mail address", /@[A-Za-z0-9]/);
  look(shown, "formula", /(?<!\u200b)\$|\$(?!\u200b)/);
  look(shown, "reference", /#\d|(?<![A-Za-z0-9])gh-\d/i);
  look(shown, "commit", /(?<![A-Za-z0-9])[0-9a-f]{7,}(?![A-Za-z0-9])/i);
  look(shown, "emoji", /:(?:100|[a-z][a-z_]*|\+1):/i);
  return found;
}
const entities = (s) => s.replace(/&(lt|amp);/g, (_, e) => ({ lt: "<", amp: "&" })[e]);

/** The text a reader sees, without the zero-width spaces. */
const seen = (md) => entitiesOutsideCode(md).replace(/\u200b/g, "");
const entitiesOutsideCode = (md) => {
  let out = "";
  let run = "";
  for (const p of [...pieces(md), { kind: "code", text: "" }]) {
    if (p.kind !== "code") run += p.text;
    else {
      out += entities(run) + p.text;
      run = "";
    }
  }
  return out;
};
const lines = (s) => s.replace(/\r\n?/g, "\n").replace(/^[ \t]+/, " ").replace(/\n[ \t]+/g, "\n");

test("plain: every text is shown as it was written, and nothing in it is acted on", () => {
  for (const text of TEXTS) {
    const md = plain(text);
    assert.deepEqual(live(md), [], `${JSON.stringify(text)} became ${JSON.stringify(md)}`);
    assert.equal(seen(md), lines(text), JSON.stringify(md));
  }
});

test("plain: ordinary text stays readable in the Markdown itself", () => {
  for (const text of ["authentication: 1 of 3 endpoint(s) accept requests — POST /save (app.js:2).", "check_dependencies: my_file_name.py:12, version 1.2.3-rc.1.", "v1.26.2"]) assert.equal(plain(text), text);
  assert.equal(plain("See https://e.example/a."), "See `https://e.example/a`.");
  assert.equal(plain("no some-model-1-20261001 here"), "no `some-model-1-20261001` here");
  assert.equal(plain("left@1.0.0"), "left@\u200b1.0.0");
});

test("the summary shows the scanned project's text as plain text, in each place it prints one", () => {
  const files = ["app.js"];
  const diff = "diff --git a/app.js b/app.js\n--- a/app.js\n+++ b/app.js\n@@ -2 +2 @@\n-a\n+b\n";
  const record = (o = {}) => ({ id: "sast:one", check: "sast", file: "app.js", line: 2, blocking: true, known: false, ...o });
  const scan = (records, findings = [], more = {}) => ({ exitCode: 1, findings: findings.map((message) => ({ message })), advisories: [], summary: [{ check: "sast", ran: true }], records, ...more });
  for (const text of TEXTS.filter((t) => t.trim() && !/[\r\n]/.test(t))) {
    const shown = plain(text.trim());
    const of = (result, o) => renderSummary(sortFindings({ result, diff, files, meta: {} }), o);
    const sorted = sortFindings({ result: scan([]), diff, files, meta: {} });
    const comparedBy = (head, base) => {
      const s = sortFindings({ result: head, diff, files, meta: {} });
      return renderSummary(s, { compared: compare({ head, base, diff, sorted: s }) });
    };
    const places = {
      finding: of(scan([], [`sast: at ${text.trim()} (app.js:2).`])),
      "compared finding": comparedBy(scan([record()], [`sast: at ${text.trim()} (app.js:2).`]), scan([])),
      "stopped early": of(scan([], [], { error: `at ${text.trim()}` })),
      "not compared": renderSummary(sorted, { compared: { status: "not-compared", why: `at ${text.trim()}` } }),
      "not checked": renderSummary({ ...sorted, scan: { ...sorted.scan, couldNotRun: [`at ${text.trim()}`] } }),
      "no longer reported": renderSummary(sorted, { compared: { status: "compared", entries: [], gone: [{ check: `at ${text.trim()}`, count: 1 }], notCompared: [], rest: [] } }),
      "a check not compared": renderSummary(sorted, { compared: { status: "compared", entries: [], gone: [], notCompared: [{ check: `at ${text.trim()}`, why: "x" }], rest: [] } }),
      "why a check was not compared": renderSummary(sorted, { compared: { status: "compared", entries: [], gone: [], notCompared: [{ check: "sast", why: `at ${text.trim()}` }], rest: [] } }),
      "a check's name": renderSummary({ ...sorted, findings: [{ check: `at ${text.trim()}`, severity: "blocking", group: "changed-line", message: "x", locations: [], related: [] }] }),
      "the review's error": renderSummary(sorted, { review: { status: "failed", note: `at ${text.trim()}` } }),
    };
    for (const [place, body] of Object.entries(places)) {
      // The review's error is followed by a full stop of the summary's own.
      const printed = place === "the review's error" ? text.trim().replace(/[.\s]+$/, "") : text.trim();
      const line = body.split("\n").find((l) => l.includes(plain(`at ${printed}`)));
      assert.ok(line, `${place}: ${JSON.stringify(shown)} is not in\n${body}`);
    }
  }
});

test("the agent-file section and its comments show a report's text as plain text", () => {
  for (const text of TEXTS) {
    assert.deepEqual(live(safe(text)), [], JSON.stringify(text));
    assert.deepEqual(live(safeOutsideCode(text)), [], JSON.stringify(text));
  }
  const body = commentBody({ id: "SDI-1", severity: "HIGH", path: "a.md", line: 1, title: "\\[a\\](//e.example/z)", explanation: "# one\n@octocat" });
  assert.ok(body.includes("\\\\\\[a\\\\\\](//e.example/z)\n\n\\# one\n@\u200boctocat\n"), body);
});

test("plainOutsideCode: a name in a code span stays one, whatever is beside it", () => {
  for (const name of ["a.md", "a`b.md", "[x](//e.example).md", "@octocat", " a "]) {
    assert.equal(plainOutsideCode(`${code(name)} is a link, not followed`), `${code(name)} is a link, not followed`);
    for (const text of TEXTS.filter((t) => !/[`\r\n]/.test(t))) {
      const md = plainOutsideCode(`${text}${code(name)}${text}`);
      assert.deepEqual(live(md), [], JSON.stringify(md));
      assert.ok(pieces(md).some((p) => p.kind === "code" && p.text.trim() === name.trim()), JSON.stringify(md));
    }
  }
  // Backticks that pair with nothing, and a span over two lines, are text.
  for (const text of ["`` a", "a ``` `` [x](//e.example)", "`a\n\n[x](//e.example)`"]) assert.deepEqual(live(plainOutsideCode(text)), [], text);
});

test("the summary's own facts are plain too: the versions, the commit, the model and why there is no result", () => {
  const sorted = (ran, meta) => ({ findings: [], counts: {}, change: { lines: 1, files: 1 }, scan: { ran, couldNotRun: [] }, meta });
  const odd = renderSummary(sorted(true, { wolfproof: "@a", head: "`@b", reviewVersion: "@c" }), { review: { status: "ran", model: "`@d" } });
  assert.match(odd, /^wolfproof @\u200ba scanned `` `@b ``:/m);
  assert.match(odd, /@\u200bc · rules/);
  assert.match(odd, /^#### Review by `` `@d ``$/m);
  const none = renderSummary(sorted(false, { scanNote: "No result for `a@b` from @e." }));
  assert.ok(none.includes("No result for `a@b` from @\u200be."), none);
});

test("an error that ends in a full stop is followed by one, not two", () => {
  const body = renderSummary({ findings: [], counts: {}, change: { lines: 1, files: 1 }, scan: { ran: true, couldNotRun: [] }, meta: {} }, { review: { status: "failed", note: "no model here." } });
  assert.match(body, /^The review failed: no model here\. See the review job's log\.$/m);
});

test("a message is cut at its first line, whichever character ends it", () => {
  const first = (end) => renderSummary({ findings: [], counts: {}, change: { lines: 1, files: 1 }, scan: { ran: true, couldNotRun: [], error: `one${end}two` }, meta: {} });
  for (const end of ["\n", "\r", "\r\n"]) {
    assert.match(first(end), /^> wolfproof stopped early: one$/m, JSON.stringify(end));
    assert.doesNotMatch(first(end), /two/, JSON.stringify(end));
  }
});

test("a summary over the limit is cut between lines", () => {
  const findings = Array.from({ length: 900 }, (_, i) => ({ message: `sast: number ${i} at https://e.example/${"a".repeat(60)}/${i} (app.js:2).` }));
  const diff = "diff --git a/app.js b/app.js\n--- a/app.js\n+++ b/app.js\n@@ -2 +2 @@\n-a\n+b\n";
  const body = renderSummary(sortFindings({ result: { exitCode: 1, findings, advisories: [], summary: [], records: [] }, diff, files: ["app.js"], meta: {} }));
  const [kept] = body.split("\n\n…(cut to fit");
  assert.ok(body.length < 61000 && kept.length < body.length);
  assert.match(kept.split("\n").at(-1), /^- \*\*blocking\*\* .* — `app\.js:2`$/);
});
