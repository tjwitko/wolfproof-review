// The deterministic half of wolfproof-review: which of wolfproof's findings sit on lines a change
// touched, the summary comment, and the prompt. No network and no AI here, so all of it is tested.

import { createHash } from "node:crypto";
import path from "node:path";

export const MARKER = "<!-- wolfproof-review:summary -->";
export const GROUPS = ["changed-line", "changed-file", "elsewhere"];
const SUMMARY_LIMIT = 60000; // GitHub rejects a comment body over 65,536 characters.

/**
 * The lines a unified diff adds or changes, per file, on the new side. Run git diff with -U0 so every
 * hunk is exactly the changed lines.
 *
 * Each hunk header's counts say how many body lines follow, and exactly that many are consumed, so a
 * "+++ " or "diff --git " line counts as a header only between hunks. Inside a hunk it is the
 * content of a changed line: an added line reading "++ b/other.py" is "+++ b/other.py" in the diff.
 * `added` is set on a file the diff creates: every line of it is the change's.
 * @returns {Map<string, {ranges: Array<[number, number]>, deleted: boolean, added?: true}>}
 */
export function parseDiff(text) {
  const files = new Map();
  let current = null;
  let added = false;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of String(text || "").split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      const c = line[0];
      let body = true;
      if (c === "+" && newLeft > 0) newLeft--;
      else if (c === "-" && oldLeft > 0) oldLeft--;
      else if (c === " " && oldLeft > 0 && newLeft > 0) oldLeft--, newLeft--;
      else if (c !== "\\") {
        // A body shorter than its header promised. git never writes one; credit nothing more to
        // this file, and read the line as a header.
        current = null;
        oldLeft = newLeft = 0;
        body = false;
      }
      // ("\ No newline at end of file" belongs to the line before it.)
      if (body) continue;
    }
    if (line.startsWith("diff --git ")) {
      current = null;
      added = false;
      continue;
    }
    if (line === "--- /dev/null") {
      added = true;
      continue;
    }
    if (line.startsWith("+++ ")) {
      // git ends the header with one tab when the name has a space in it ("+++ b/sp ace.py\t"), and
      // quotes a name that has a tab of its own. Strip only that tab: a space can be part of the name,
      // and "victim.py " is a different file from "victim.py".
      const target = line.slice(4).replace(/\t$/, "");
      if (target === "/dev/null") {
        current = null; // a deleted file has no new lines
        continue;
      }
      const file = unquote(target).replace(/^b\//, "");
      current = files.get(file) || { ranges: [], deleted: false };
      if (added) current.added = true;
      files.set(file, current);
      continue;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
      const start = Number(hunk[2]);
      newLeft = hunk[3] === undefined ? 1 : Number(hunk[3]);
      if (current && newLeft > 0) current.ranges.push([start, start + newLeft - 1]);
    }
  }
  return files;
}

// The escapes git writes in a quoted name (core.quotePath=false still quotes a tab, a newline, a double
// quote, a backslash and other control characters), with \ooo for one byte of the name.
const ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/** A name as git writes it in a "+++ " header, quoted when it has to be: "b/t\tab.py" is b/<tab>ab.py. */
export function unquote(p) {
  if (!(p.length >= 2 && p.startsWith('"') && p.endsWith('"'))) return p;
  // A backslash byte is never part of a multi-byte UTF-8 character, so the escapes can be read from the bytes.
  const src = Buffer.from(p.slice(1, -1), "utf8");
  const out = [];
  for (let i = 0; i < src.length; i++) {
    if (src[i] !== 0x5c || i + 1 >= src.length) {
      out.push(src[i]);
      continue;
    }
    const oct = src.subarray(i + 1, i + 4).toString("latin1");
    const next = String.fromCharCode(src[i + 1]);
    if (/^[0-3][0-7]{2}$/.test(oct)) {
      out.push(parseInt(oct, 8));
      i += 3;
    } else if (next in ESCAPES) {
      out.push(ESCAPES[next]);
      i += 1;
    } else out.push(src[i]);
  }
  return Buffer.from(out).toString("utf8");
}

export function onChangedLine(changed, file, line) {
  const f = changed.get(file);
  return Boolean(f && line && f.ranges.some(([a, b]) => line >= a && line <= b));
}

/** A glob (`*`, `**`, `?`) as a regular expression over a repository-relative path. */
export function globToRegExp(glob) {
  let re = "";
  const g = glob.trim().replace(/^\.\//, "");
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*" && g[i + 1] === "*") {
      re += g[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += g[i + 2] === "/" ? 2 : 1;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  // A pattern naming a directory covers what is under it.
  return new RegExp(`^${re}(?:/.*)?$`);
}

export function ignoredBy(patterns) {
  const res = (patterns || []).filter((p) => p.trim()).map(globToRegExp);
  return (file) => res.some((r) => r.test(file));
}

/** The check a message comes from: wolfproof starts each one with it, as in "sast: SQL injection ...". */
export function checkOf(message) {
  const m = /^([a-z][a-z0-9_ ()./-]{0,40}?):\s/i.exec(String(message || ""));
  return m ? m[1] : "other";
}

const PATH_CHAR = /[A-Za-z0-9_@+.\/-]/;
const TOKEN = /[A-Za-z0-9_@+.\/-]+(?::\d+(?:-\d+)?)?/g;
const PLAIN_NAME = /^[A-Za-z0-9_@+.\/-]+$/;

// The repository's names a token cannot hold whole (a space, a quote, a letter outside ASCII), longest
// first, found by searching for each name itself. Kept per file set: sortFindings asks once per finding.
const oddNames = new WeakMap();
function oddNamesOf(fileSet) {
  let list = oddNames.get(fileSet);
  if (!list) {
    list = [...fileSet].filter((f) => f && !PLAIN_NAME.test(f)).sort((a, b) => b.length - a.length);
    oddNames.set(fileSet, list);
  }
  return list;
}

/**
 * The repository files a message names, with a line when it gives one. Only names that are files in
 * the repository count, so "0.0.0.0:0" or "node:20-alpine" are never read as locations.
 *
 * Every file whose name fits the text at a place is named, overlapping or not, and the sort takes the
 * best-placed of them: "x ace.py:20" names both x ace.py and ace.py. A pull request picks its own file
 * names, so it can add candidates (a file named "— evil.py", empty or renamed and so not in the
 * change) but never take its own changed file out of them. A space at either end of a name is also the
 * space between words, so "victim.py :20" names victim.py as well, with the line; text that fits only
 * app.py ("(app.py:20)") names only app.py. Trailing punctuation may be the name's own or the
 * sentence's: "app.py.. It hides" names app.py. and app.py.
 *
 * The project's root may lead a name ("/work/p/app.py:3") and counts in its match. The message itself
 * is never rewritten, so a folder that repeats the root's path stays part of the name it is in.
 */
export function locationsIn(message, fileSet, root = "") {
  const text = String(message || "");
  const prefix = root ? root.replace(/\/+$/, "") + "/" : "";
  const hits = [];
  // A name at `at`, its lead-in (the root or "./") starting at `start`: its line, and where it ends,
  // or null when a path character runs on into the name from either side.
  const fit = (start, at, name) => {
    if (start > 0 && PATH_CHAR.test(text[start - 1])) return null;
    const lineRef = /^:(\d+)(?:-\d+)?/.exec(text.slice(at + name.length));
    const end = at + name.length + (lineRef ? lineRef[0].length : 0);
    const next = text.slice(end).replace(/^[.,;)]+/, "")[0];
    if (next !== undefined && PATH_CHAR.test(next)) return null;
    return { line: lineRef ? Number(lineRef[1]) : null, end };
  };
  const leadIn = (at) =>
    prefix && text.startsWith(prefix, at - prefix.length) && !(at - prefix.length > 0 && PATH_CHAR.test(text[at - prefix.length - 1]))
      ? at - prefix.length
      : text.startsWith("./", at - 2)
        ? at - 2
        : at;
  // A plain name is one token. Its lead-in is part of the token unless the root has a blank in it. The
  // token with each length of its trailing punctuation, all of it to none, is a candidate.
  const plain = (m, start) => {
    for (let k = m[0].length; k > 0; k--) {
      let token = m[0].slice(0, k);
      let line = null;
      const withLine = /^(.*?):(\d+)(?:-\d+)?$/.exec(token);
      if (withLine) {
        token = withLine[1];
        line = Number(withLine[2]);
      }
      token = token.replace(/:+$/, "");
      if (prefix && token.startsWith(prefix)) token = token.slice(prefix.length);
      token = token.replace(/^\.\//, "");
      if (token && fileSet.has(token)) hits.push({ file: token, line, start, end: m.index + k, also: [] });
      if (!/[.,;)]$/.test(m[0].slice(0, k))) break;
    }
  };
  for (const m of text.matchAll(TOKEN)) plain(m, m.index);
  if (prefix && !PLAIN_NAME.test(prefix)) {
    for (let p = text.indexOf(prefix); p !== -1; p = text.indexOf(prefix, p + 1)) {
      if (p > 0 && PATH_CHAR.test(text[p - 1])) continue;
      const sticky = new RegExp(TOKEN.source, "y");
      sticky.lastIndex = p + prefix.length;
      const m = sticky.exec(text);
      if (m) plain(m, p);
    }
  }
  for (const name of oddNamesOf(fileSet)) {
    // The same name without its space at the start, the end, or both: text that fits this name fits it too.
    const twins = [...new Set([name.trimStart(), name.trimEnd(), name.trim()])].filter((t) => t !== name && fileSet.has(t));
    for (let i = text.indexOf(name); i !== -1; i = text.indexOf(name, i + 1)) {
      const start = leadIn(i);
      const f = fit(start, i, name);
      if (f) hits.push({ file: name, line: f.line, start, end: f.end, also: twins });
    }
  }
  hits.sort((a, b) => a.start - b.start || a.end - b.end);
  const found = [];
  for (const h of hits) {
    let line = h.line;
    if (line === null) {
      // "Dockerfile builds on ... — line 1 FROM": a line given in words, before the next name that starts
      // after this one ends (one that overlaps this one names the same place).
      const until = Math.min(text.length, ...hits.filter((g) => g.start >= h.end).map((g) => g.start));
      const after = text.slice(h.end, Math.min(until, h.end + 120));
      const words = /\bline (\d+)\b/.exec(after);
      if (words) line = Number(words[1]);
    }
    for (const file of [h.file, ...h.also]) if (!found.some((f) => f.file === file && f.line === line)) found.push({ file, line });
  }
  // A file named once with a line and once without: the line says more.
  return found.filter((f) => f.line !== null || !found.some((g) => g.file === f.file && g.line !== null));
}

// Checks whose findings name no file but are about files of a known kind, so a change to such a file
// is related to the finding: a dependency finding when the change edits package.json, say.
const RELATED = [
  {
    check: /^(check_dependencies|dependencies|dep-audit)/,
    file: /(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|requirements[^/]*\.txt|Pipfile(\.lock)?|poetry\.lock|pyproject\.toml|uv\.lock|go\.(mod|sum)|Cargo\.(toml|lock)|Gemfile(\.lock)?|composer\.(json|lock)|pom\.xml|build\.gradle(\.kts)?|gradle\.lockfile|[^/]+\.csproj|packages\.lock\.json)$/,
  },
  { check: /^(dockerfile|trivy)/, file: /(^|\/)([^/]*\.)?Dockerfile(\.[^/]+)?$|\.dockerfile$/i },
  { check: /^(retention|immutability|iam|checkov \(terraform\)|terraform|infrastructure)/, file: /\.tf$/ },
];

function relatedFiles(check, changedFiles) {
  const rule = RELATED.find((r) => r.check.test(check));
  return rule ? changedFiles.filter((f) => rule.file.test(f)) : [];
}

const rank = (g) => GROUPS.indexOf(g);

/**
 * Sort wolfproof's findings by where they are relative to the change.
 * @param {{ result: object|null, diff: string, files: string[], root?: string, ignore?: string[], meta?: object }} input
 */
export function sortFindings({ result, diff, files, root = "", ignore = [], meta = {} }) {
  const isIgnored = ignoredBy(ignore);
  const changed = parseDiff(diff);
  for (const f of [...changed.keys()]) if (isIgnored(f)) changed.delete(f);
  const fileSet = new Set(files);
  const changedFiles = [...changed.keys()];
  const changedLines = [...changed.values()].reduce((n, f) => n + f.ranges.reduce((m, [a, b]) => m + b - a + 1, 0), 0);

  const out = {
    meta,
    scan: result
      ? {
          ran: true,
          exitCode: result.exitCode ?? null,
          outcome: result.exitCode === 0 ? "clean" : result.exitCode === 1 ? "blocked" : "incomplete",
          blocking: result.blocking ?? null,
          couldNotRun: (result.couldNotRun || []).map(String),
          error: result.error || null,
        }
      : { ran: false },
    change: { files: changedFiles.length, lines: changedLines, changedFiles },
    findings: [],
    counts: { "changed-line": 0, "changed-file": 0, elsewhere: 0, ignored: 0 },
  };
  if (!result) return out;

  const entries = [
    ...(result.findings || []).map((f) => ({ ...f, severity: f.severity || "blocking" })),
    ...(result.advisories || []).map((f) => ({ ...f, severity: f.severity || "advisory" })),
  ];
  for (const entry of entries) {
    const message = String(entry.message || "");
    const check = checkOf(message);
    const all = locationsIn(message, fileSet, root || result.project || "");
    const locations = all
      .filter((l) => !isIgnored(l.file))
      .map((l) => ({
        ...l,
        group: onChangedLine(changed, l.file, l.line) ? "changed-line" : changed.has(l.file) ? "changed-file" : "elsewhere",
        ...(!l.line && changed.get(l.file)?.added ? { added: true } : {}),
      }));
    if (all.length && !locations.length) {
      out.counts.ignored++;
      continue;
    }
    let group = locations.length ? locations.map((l) => l.group).sort((a, b) => rank(a) - rank(b))[0] : "elsewhere";
    let related = [];
    if (!locations.length) {
      related = relatedFiles(check, changedFiles);
      if (related.length) group = "changed-file";
    }
    out.counts[group]++;
    out.findings.push({ check, severity: entry.severity, group, message, locations, related });
  }
  out.findings.sort((a, b) => rank(a.group) - rank(b.group) || (a.severity === b.severity ? 0 : a.severity === "blocking" ? -1 : 1));
  return out;
}

// ---- The summary comment ------------------------------------------------------------------------

function firstLine(message, max = 320) {
  const one = String(message).split(/[\r\n]/)[0].trim();
  return one.length > max ? one.slice(0, max - 1) + "…" : one;
}

/**
 * Text in a code span. A file name is the pull request's to pick: a backtick in it gets a longer fence,
 * and a control character, a newline that would end the list and could close the <details> included,
 * is written as an escape.
 */
export function code(s) {
  const t = String(s).replace(/[\u0000-\u001f\u007f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
  const run = Math.max(0, ...[...t.matchAll(/`+/g)].map((m) => m[0].length));
  // CommonMark drops one space from each end of a span that has both; a padding space keeps the name's.
  const pad = run || (/^ /.test(t) && / $/.test(t)) ? " " : "";
  const fence = "`".repeat(run + 1);
  return `${fence}${pad}${t}${pad}${fence}`;
}

function where(f, group) {
  const locs = f.locations.filter((l) => l.group === group).map((l) => code(`${l.file}${l.line ? `:${l.line}` : ""}`));
  if (locs.length) return ` — ${locs.slice(0, 6).join(", ")}${locs.length > 6 ? `, +${locs.length - 6} more` : ""}`;
  if (f.related.length) return ` — related: this change edits ${f.related.slice(0, 3).map(code).join(", ")}`;
  return "";
}

// An address, or a run of hex digits that could be a commit's hash, with the
// words a hyphen joins to it. Each goes in a code span.
const ADDRESS_OR_HASH = /(?:https?|ftp):\/\/[^\s<>`]*|(?<![A-Za-z0-9])www\.[^\s<>`]*|(?<![A-Za-z0-9])(?:[a-z0-9]+-)*[0-9a-f]{7,}(?:-[0-9a-f]+)*(?:(?![A-Za-z0-9])|(?=(?:https?|ftp):\/\/))/gi;

// Two code spans with nothing between them would be one run of backticks, and neither a span.
const beside = (a, b) => (a.endsWith("`") && b.startsWith("`") ? `${a}\u200b${b}` : a + b);

/** Text with no address or hash in it, with every character Markdown or GitHub reads made plain. */
const literal = (s) =>
  s
    // A backslash stops what Markdown reads. `_` inside a word means nothing to it, and stays readable.
    .replace(/[\\`*[\]!~|]|(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/g, "\\$&")
    .replace(/^( ?)([-+=>#]|\d{1,9}(?=[.)](?:\s|$)))/gm, (_, space, c) => (/\d/.test(c) ? `${space}${c}\\` : `${space}\\${c}`))
    .replace(/&(?=[#A-Za-z])/g, "&amp;")
    .replace(/</g, "&lt;")
    // GitHub looks for these in the text as shown, where a backslash is gone: a zero-width space parts them.
    .replace(/@|#(?=\d)|(?<![A-Za-z0-9])gh-(?=\d)|:(?=(?:100|1234|\d*[a-z_+-][a-z0-9_+-]*):)/gi, "$&\u200b")
    // A formula starts and ends at a `$` with no such space on one of its sides.
    .replace(/\$/g, "\u200b$$\u200b");

/**
 * Text from outside, the scanned project's or a model's, as Markdown that shows it as plain text: no
 * link, image, mention, reference, formatting or HTML. Use code() for a name or a place.
 */
export function plain(s) {
  // Space at the start of a line could make it a code block.
  const t = String(s).replace(/\r\n?/g, "\n").replace(/^[ \t]+/, " ").replace(/\n[ \t]+/g, "\n");
  let out = "";
  let last = 0;
  for (const m of t.matchAll(ADDRESS_OR_HASH)) {
    // Punctuation after an address ends the sentence, not the address.
    const span = m[0].replace(/[).,;:!?'"\]]+$/, "");
    out = beside(out + literal(t.slice(last, m.index)), code(span));
    last = m.index + span.length;
  }
  return out + literal(t.slice(last));
}

/** plain() on the text around code spans, for a text of ours that has names in code(). */
export function plainOutsideCode(s, around = plain) {
  const t = String(s);
  let out = "";
  let last = 0;
  // A span as CommonMark has it: two whole runs of backticks, equally long. code() never leaves a line end in one.
  for (const m of t.matchAll(/(?<!`)(`+)(?!`)[^\r\n]*?[^`\r\n]\1(?!`)/g)) {
    out = beside(beside(out, around(t.slice(last, m.index))), m[0]);
    last = m.index + m[0].length;
  }
  return beside(out, around(t.slice(last)));
}

/**
 * Whether a review that was due happened. "finished": the model ended its review. "unfinished": a
 * review was due and did not end normally (a budget, turn or time limit, a reply cut off, an API
 * error, a step that left no result) or could not start because the scan left nothing. "skipped":
 * none was due (no key, a fork's pull request, not asked for).
 */
export function reviewOutcome(status) {
  if (status === "ran") return "finished";
  return status === "failed" || status === "no-scan" ? "unfinished" : "skipped";
}

/**
 * The review's status at the end of the job, from the plan step's status and run.json. A review the
 * plan said to run that left no run.json failed; a plan step that set nothing left nothing to review.
 */
export function finalStatus(plan, ran) {
  if (plan === "run") return ran?.status === "ran" ? "ran" : "failed";
  return typeof plan === "string" && plan ? plan : "no-scan";
}

/** The line that opens the summary when a review that was due did not finish. */
function unfinishedLine(c) {
  const posted = c.posted ? `, after ${c.posted} inline comment(s)` : "";
  let what;
  if (c.status === "no-scan") what = "**The model's review did not run.** The scan job left nothing to review.";
  else if (c.stopped === "input-tokens") {
    what = `**The model's review did not finish.** It stopped at its input-token budget${c.maxInputTokens ? ` of ${c.maxInputTokens} tokens` : ""}${posted}, so part of this change was not reviewed.`;
  } else {
    what = `**The model's review did not finish.** ${c.note ? `${plain(firstLine(c.note, 300).replace(/[.\s]+$/, ""))}${posted}.` : `It failed${posted}.`} Part of this change may not have been reviewed.`;
  }
  const check =
    c.onUnfinished === "fail"
      ? "The review check fails for this, because the calling workflow sets `on-unfinished: fail`."
      : "The review check still passes. Set `on-unfinished: fail` in the calling workflow to make it fail instead.";
  return `> ⚠️ ${what} ${check}`;
}

/**
 * Which part of the summary a finding belongs in:
 * - "change": on a line the change added or modified, in a file it created, or about a kind of file it
 *   edited (a dependency finding when it edits package.json);
 * - "unplaced": the scanner gives no line in a file the change modified, or names no file at all, so
 *   nobody can say from the finding whether the change caused it. Never counted as someone else's;
 * - "other": on lines the change did not touch.
 */
export function placeOf(f) {
  if (f.group === "changed-line" || f.related.length) return "change";
  const touched = f.locations.filter((l) => l.group === "changed-file");
  // A package file the change edited, named with no line: about this change as much as one not named.
  const kind = RELATED.find((r) => r.check.test(f.check));
  if (touched.some((l) => l.added || (!l.line && kind?.file.test(l.file)))) return "change";
  // One about a known kind of file, none of which this change edits, is not from this change.
  if (!f.locations.length) return kind ? "other" : "unplaced";
  return touched.some((l) => !l.line) ? "unplaced" : "other";
}

// What the summary keeps in its own comment to compare the next push with: how many blocking findings
// were outside the change at the review of this pull request that had the fewest, and which wolfproof
// counted them. The fewest, not the first: after some are fixed, new ones must still show as a rise.
// Read only from beside the marker that opens the comment: a file's name could spell it further down.
const BASELINE = /^<!-- wolfproof-review:summary --><!-- wolfproof-review:outside (\d{1,7}) (v[0-9][0-9A-Za-z.+-]{0,40}) -->/;

/** The baseline in an earlier summary comment, or null. */
export function baselineIn(body) {
  const m = BASELINE.exec(String(body || ""));
  return m ? { outside: Number(m[1]), wolfproof: m[2] } : null;
}

const NAMED_PLACES = 20;
const SET_ASIDE = new Set(["known", "reviewed"]);
const STATE = { blocking: "**blocking**", advisory: "advisory", known: "known, set aside", reviewed: "reviewed, set aside" };

/** What of the comparison with the base is listed, and what is only counted. */
function comparedParts(compared) {
  const of = (state) => compared.entries.filter((e) => e.state === state);
  const old = of("before").filter((e) => !SET_ASIDE.has(e.as));
  // One that is listed with the added ones, among identical lines, is not listed a second time.
  const onLine = old.filter((e) => e.places.length === 1 && e.places[0].touched);
  return { added: of("added"), worse: of("worse"), lighter: of("lighter"), onLine, elsewhere: old.filter((e) => !onLine.includes(e)) };
}
const total = (entries) => entries.reduce((n, e) => n + e.count, 0);
const blockingOf = (entries) => entries.filter((e) => e.as === "blocking");

/** The list of compared findings: one line for each text, state and note, with every place it holds for. */
function comparedLines(entries) {
  const groups = new Map();
  for (const e of entries) {
    const [p] = e.places;
    const notes = [];
    if (e.was) notes.push(e.was === "advisory" ? "an advisory before this change" : `set aside as ${e.was} before this change`);
    if (e.movedFrom) notes.push(`may have moved from ${code(e.movedFrom)}`);
    // Only where the file is known: most dependency findings name none.
    if (e.state !== "before" && e.places.length === 1 && p.file && (p.line ? !p.touched : !p.inChange)) notes.push("not on a line this change touches");
    const one = e.places.length > 1;
    if (one) notes.push(`${e.count} of these ${e.places.length}, on identical lines`);
    const places = e.places.map((x) => (x.file ? `${x.file}${x.line ? `:${x.line}` : ""}` : null)).filter(Boolean);
    // A text that stands for several findings does not say which one a place without a line is.
    const names = !e.text || !places.length || (e.text.shared && !p.line) ? [...new Set([...(e.text ? [] : places), e.id])] : places;
    const said = e.text ? `**${plain(e.text.check)}**: ${plain(firstLine(e.text.message.replace(`${e.text.check}: `, "")))}` : `**${plain(e.check)}**`;
    const key = JSON.stringify([said, e.as, notes, Boolean(e.text?.shared), one ? e.id : ""]);
    if (!groups.has(key)) groups.set(key, { said, as: e.as, notes, shared: Boolean(e.text?.shared), names: [] });
    groups.get(key).names.push(...names);
  }
  return [...groups.values()]
    .sort((a, b) => (b.as === "blocking") - (a.as === "blocking"))
    .map((g) => {
      const shown = g.names.slice(0, NAMED_PLACES).map(code).join(", ") + (g.names.length > NAMED_PLACES ? `, +${g.names.length - NAMED_PLACES} more` : "");
      return `- ${STATE[g.as]} · ${g.said} — ${g.shared ? "of these, " : ""}${shown}${g.notes.length ? ` (${g.notes.join("; ")})` : ""}`;
    });
}

/**
 * The one summary comment, rewritten on each push.
 * @param {object} sorted sortFindings' output
 * @param {{ review?: {status: string, model?: string, posted?: number, offDiff?: Array<{path: string, line: number}>, note?: string, stopped?: string, maxInputTokens?: number, onUnfinished?: string}, skills?: string, previous?: string, compared?: object|null }} extra
 *   previous: the summary comment an earlier push left, if there is one
 *   compared: added.mjs's answer, when the base was to be scanned too. Without it the summary sorts by lines only
 */
export function renderSummary(sorted, { review = { status: "not-run" }, skills = "", previous = "", compared = null } = {}) {
  const m = sorted.meta || {};
  const head = m.head ? ` ${code(String(m.head).slice(0, 7))}` : "";
  const out = [MARKER, "### wolfproof review", ""];
  const sortedOut = (findings) => {
    const by = { change: [], unplaced: [], other: [] };
    for (const f of findings) by[placeOf(f)].push(f);
    return by;
  };
  const all = sortedOut(sorted.findings);
  const cmp = sorted.scan.ran && compared?.status === "compared" ? comparedParts(compared) : null;
  // With a comparison, the lines a finding is on decide only for one that could not be compared.
  const placed = cmp ? sortedOut(compared.rest) : all;
  // An advisory with no line is a note about the project or the file, and only counted.
  const unplaced = placed.unplaced.filter((f) => f.severity === "blocking");
  const blockingIn = (list) => list.filter((f) => f.severity === "blocking").length;
  // First, so nobody reads a list of comments as the whole review when it is part of one.
  if (reviewOutcome(review.status) === "unfinished") out.push(unfinishedLine(review), "");
  if (!sorted.scan.ran) {
    out.push(`wolfproof did not produce a result for${head || " this change"}, so there are no scanner findings below. ${m.scanNote ? plainOutsideCode(m.scanNote) : "See the scan job's log."}`);
  } else {
    const s = sorted.scan;
    const incomplete = s.outcome === "incomplete" ? ", and the scan did not finish every check" : "";
    if (cmp) {
      const { added, worse, lighter } = cmp;
      out.push(
        `wolfproof ${plain(m.wolfproof || "")} scanned${head} and the commit it started from: **${added.length ? `${total(added)} finding(s) added by this change, ${total(blockingOf(added))} blocking` : "no finding added by this change"}` +
          `${worse.length ? `, and ${total(worse)} that blocks now and did not before` : ""}${lighter.length ? `, and ${total(lighter)} that blocked before and does not now` : ""}${placed.change.length ? `, and ${placed.change.length} on this change that could not be compared, ${blockingIn(placed.change)} blocking` : ""}` +
          `${unplaced.length ? `, and ${unplaced.length} blocking that may be from it` : ""}**${incomplete}. This review is comment-only: no finding fails the build.`
      );
    } else out.push(
      `wolfproof ${plain(m.wolfproof || "")} scanned${head}: **${placed.change.length ? `${placed.change.length} finding(s) on this change, ${blockingIn(placed.change)} blocking` : "no finding on this change's lines"}${unplaced.length ? `, and ${unplaced.length} blocking that may be from it` : ""}**${incomplete}. ` +
        `This review is comment-only: no finding fails the build.`
    );
    if (s.error) out.push("", `> wolfproof stopped early: ${plain(firstLine(s.error, 300))}`);
    if (s.couldNotRun.length) out.push("", `> Not checked on this runner: ${plain(s.couldNotRun.map((c) => firstLine(c, 160)).join("; "))}`);
    if (compared && !cmp) out.push("", `> Not compared with the commit this change started from: ${plain(compared.why)}. The findings are sorted by the lines this change touches.`);
    if (cmp && compared.notCompared.length) {
      out.push("", `> Not compared with the commit this change started from: ${compared.notCompared.map((c) => `${plain(c.check)} (there: ${plain(c.why)})`).join("; ")}. Findings of ${compared.notCompared.length === 1 ? "this check" : "these checks"} are sorted by the lines this change touches.`);
    }
  }
  out.push("", `The change: ${sorted.change.lines} line(s) added or modified in ${sorted.change.files} file(s).`);
  if (m.diffMismatch) {
    out.push("", "> ⚠️ The scan job's diff did not match the pull request's commits, so this review used the diff it computed itself. The pull request's code runs in the scan job and may have changed the scan's files.");
  }

  // One line per message, however often the scanner repeats it (one it gives no line for repeats alike).
  const text = (f) => (f.message.startsWith(`${f.check}: `) ? f.message.slice(f.check.length + 2) : f.message);
  const lines = (list, group) => {
    const seen = new Map();
    for (const f of list) {
      const line = `- ${f.severity === "blocking" ? "**blocking**" : "advisory"} · **${plain(f.check)}**: ${plain(firstLine(text(f)))}${where(f, group || f.group)}`;
      seen.set(line, (seen.get(line) || 0) + 1);
    }
    return [...seen].map(([line, n]) => (n > 1 ? `${line} (${n} times)` : line));
  };
  const fold = (title, list) => out.push("", `<details><summary>${title}</summary>`, "", ...lines(list), "", "</details>");

  if (cmp?.added.length) out.push("", `#### Added by this change (${total(cmp.added)})`, "", ...comparedLines(cmp.added));
  if (cmp?.worse.length) out.push("", `#### Blocks now, did not before this change (${total(cmp.worse)})`, "", ...comparedLines(cmp.worse));
  // A review, a snapshot or an exemption in the change can do this, so it is named, and not only counted.
  if (cmp?.lighter.length) out.push("", `#### Blocked before this change, does not now (${total(cmp.lighter)})`, "", ...comparedLines(cmp.lighter));
  if (placed.change.length) out.push("", `#### On this change${cmp ? ", not compared" : ""} (${placed.change.length})`, "", ...lines(placed.change));
  if (unplaced.length) fold(`May be from this change: ${unplaced.length} blocking finding(s) the scanner gives no line for`, unplaced);

  if (cmp?.onLine.length) out.push("", `#### Already there before this change, on lines it touches (${total(cmp.onLine)})`, "", ...comparedLines(cmp.onLine));

  const outside = blockingIn(all.other);
  const before = baselineIn(previous);
  const same = before && before.wolfproof === m.wolfproof;
  if (cmp) {
    const old = total(blockingOf(cmp.elsewhere));
    const other = blockingIn(placed.other);
    const how = "**The code owners should review them.** Run `/wolfproof-review --all` for the full list ([how](https://github.com/tjwitko/wolfproof-review#audit-the-whole-repository)).";
    if (old || other) {
      out.push("", "> [!IMPORTANT]");
      if (old) out.push(`> **Already there before this change, elsewhere: ${old} blocking finding(s).**${other ? "" : ` ${how}`}`);
      if (other) out.push(...(old ? [">"] : []), `> **Not compared, and not on lines this change touches: ${other}${old ? " more" : ""} blocking finding(s).** ${how}`);
    }
    // An exemption or an ignore entry takes findings away too, so it is said, and not as a fix.
    const gone = compared.gone.reduce((n, c) => n + c.count, 0);
    if (gone) out.push("", `${gone} finding(s) from before this change are no longer reported (${compared.gone.map((c) => `${plain(c.check)}: ${c.count}`).join(", ")}).`);
  } else if (outside) {
    out.push(
      "",
      `> [!IMPORTANT]`,
      `> **Not part of this pull request's changes: ${outside} other blocking finding(s) in this repository.** They are on lines this pull request did not add or modify. **The code owners should review them.** Run \`/wolfproof-review --all\` for the full list ([how](https://github.com/tjwitko/wolfproof-review#audit-the-whole-repository)).`
    );
    if (same && outside > before.outside) {
      out.push(">", `> There were ${before.outside} at an earlier review of this pull request. Check whether this change, or an update of its branch, added the other ${outside - before.outside}.`);
    }
  }
  // With no model to read the files the change touched, their other findings stay readable here.
  const touched = review.status === "ran" ? [] : placed.other.filter((f) => f.group === "changed-file");
  const near = review.status === "ran" || !cmp ? [] : cmp.elsewhere.filter((e) => e.places.length === 1 && e.places[0].inChange);
  if (near.length) out.push("", `<details><summary>Already there before this change, in files it touches: ${total(near)} finding(s)</summary>`, "", ...comparedLines(near), "", "</details>");
  if (touched.length) fold(`Not on changed lines, in files this change touched: ${touched.length} finding(s)`, touched);
  const notes = [...placed.unplaced.filter((f) => !unplaced.includes(f)), ...placed.other.filter((f) => !touched.includes(f))].filter((f) => f.severity !== "blocking").length + (cmp ? total(cmp.elsewhere.filter((e) => e.as === "advisory" && !near.includes(e))) : 0);
  if (notes || sorted.counts.ignored) {
    out.push("", `<sub>${notes} advisory note(s) not on this change, not listed${sorted.counts.ignored ? `; ${sorted.counts.ignored} finding(s) in ignored paths` : ""}.</sub>`);
  }

  const c = review;
  out.push("", c.model ? `#### Review by ${code(c.model)}` : "#### The model's review", "");
  if (c.status === "ran") {
    out.push(`${c.posted ?? 0} inline comment(s) on changed lines.`);
  } else if (c.status === "no-key") {
    out.push("Skipped: this repository has no `REVIEW_API_KEY` secret (or `ANTHROPIC_API_KEY`, for the Anthropic provider with no `base-url`). The scanner summary above still runs.");
  } else if (c.status === "fork") out.push("Skipped: a pull request from a fork gets no secrets, so the model did not run.");
  else if (c.status === "no-scan") out.push("Skipped: the scan job left nothing to review. See its log.");
  else if (c.status === "failed" && c.stopped === "input-tokens") {
    out.push(
      `The review stopped at its input-token budget${c.maxInputTokens ? ` of ${c.maxInputTokens} tokens` : ""}, before it finished. ` +
        "The workflow's `max-input-tokens` input sets the budget. See the review job's log."
    );
    if (c.posted) out.push("", `It posted ${c.posted} inline comment(s) before it stopped.`);
  } else if (c.status === "failed") {
    out.push(`The review failed${c.note ? `: ${plain(firstLine(c.note, 300).replace(/[.\s]+$/, ""))}` : ""}. See the review job's log.`);
    if (c.posted) out.push("", `It posted ${c.posted} inline comment(s) before it stopped.`);
  } else out.push("Not run.");
  if (c.offDiff?.length) {
    out.push("", `⚠️ ${c.offDiff.length} comment(s) landed on lines this change did not modify: ${c.offDiff.map((o) => code(`${o.path}:${o.line}`)).join(", ")}. Please report this to wolfproof-review.`);
  }
  if (skills) out.push(skills);
  out.push("", `<sub>[wolfproof-review](https://github.com/tjwitko/wolfproof-review) ${plain(m.reviewVersion || "")} · rules from wolfproof's checks.md</sub>`);

  // A scan that did not finish finds fewer, so it never sets the number.
  const finished = sorted.scan.ran && sorted.scan.outcome !== "incomplete" && !sorted.scan.couldNotRun.length;
  const keep = !finished ? before : { outside: same ? Math.min(before.outside, outside) : outside, wolfproof: m.wolfproof };
  const opening = keep ? `${MARKER}<!-- wolfproof-review:outside ${keep.outside} ${keep.wolfproof} -->` : MARKER;
  if (baselineIn(opening)) out[0] = opening;

  let body = out.join("\n");
  // Cut between lines: half a code span is not one.
  if (body.length > SUMMARY_LIMIT) body = body.slice(0, body.lastIndexOf("\n", SUMMARY_LIMIT)) + "\n\n…(cut to fit GitHub's comment limit; the full list is in the job summary)\n";
  return body;
}

// ---- After the review: did any comment land off the diff? -------------------------------------------

/** Review comments, as GitHub's API returns them, on lines the change did not add or modify. */
export function offDiff(comments, changed) {
  return comments
    .filter((c) => {
      const line = c.line ?? c.original_line;
      const start = c.start_line ?? line;
      if (!line) return true;
      for (let l = start; l <= line; l++) if (!onChangedLine(changed, c.path, l)) return true;
      return false;
    })
    .map((c) => ({ path: c.path, line: c.line ?? c.original_line ?? null }));
}

/**
 * The lines each file gained, from GitHub's own patches (pulls/{pr}/files), for checking the comments
 * against the diff GitHub shows rather than the one this job computed. A patch has context lines, so
 * only its "+" lines count. A file GitHub sent no patch for is listed in `unknown`: its lines cannot be
 * checked.
 * @param {Array<{filename: string, status?: string, patch?: string}>} files
 * @returns {{changed: Map<string, {ranges: Array<[number, number]>}>, unknown: Set<string>}}
 */
export function changedFromPatches(files) {
  const changed = new Map();
  const unknown = new Set();
  for (const f of files || []) {
    if (!f?.filename) continue;
    if (typeof f.patch !== "string") {
      // A rename with no changes has no patch and no lines; anything else without one is unknown.
      if (f.changes === 0) changed.set(f.filename, { ranges: [] });
      else if (f.status !== "removed") unknown.add(f.filename);
      continue;
    }
    const ranges = [];
    let line = 0;
    let inHunk = false;
    for (const l of f.patch.split("\n")) {
      const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
      if (h) {
        line = Number(h[1]);
        inHunk = true;
      } else if (!inHunk || l.startsWith("-") || l.startsWith("\\")) {
        continue;
      } else if (l.startsWith("+")) {
        const last = ranges.at(-1);
        if (last && last[1] === line - 1) last[1] = line;
        else ranges.push([line, line]);
        line++;
      } else line++; // a context line
    }
    changed.set(f.filename, { ranges });
  }
  return { changed, unknown };
}

/** Files whose changed lines differ between two parses: this job's diff and GitHub's patches. */
export function diffDisagreement(ours, github, unknown = new Set()) {
  const key = (m, f) => JSON.stringify(m.get(f)?.ranges || []);
  const names = new Set([...ours.keys(), ...github.keys()]);
  return [...names].filter((f) => !unknown.has(f) && key(ours, f) !== key(github, f)).sort();
}

// ---- The prompt ---------------------------------------------------------------------------------

export function stripFrontMatter(md) {
  return String(md).replace(/^---\n[\s\S]*?\n---\n+/, "");
}

/**
 * The reviewer's instructions, with this run's paths and limits after them.
 * @param {string} agentMd the agent file, front matter included
 */
export function buildPrompt(agentMd, ctx) {
  const lines = [
    stripFrontMatter(agentMd).trim(),
    "",
    "## This run",
    "",
    `- Mode: ${ctx.mode === "local" ? "local — print the review in your reply" : "GitHub pull request — post inline comments"}.`,
    `- The code at the change's head: \`${ctx.codeDir}\`. Read files there.`,
    `- The diff (zero lines of context): \`${ctx.diffPath}\`.`,
    `- The sorted findings: \`${ctx.sortedPath}\`.`,
    `- The rulebook: \`${ctx.rulebookPath}\`.`,
  ];
  if (ctx.existingPath) lines.push(`- Inline comments already on this pull request, from earlier runs: \`${ctx.existingPath}\`. Do not repeat one.`);
  lines.push(`- At most ${ctx.maxComments} comments.`);
  if (ctx.mode !== "local") {
    lines.push(
      `- Post each comment with the \`create_inline_comment\` tool: \`path\` relative to the repository root (without the \`${ctx.codeDir}/\` prefix), \`line\` the new-file line number, \`start_line\` only for a range. It accepts only lines the change added or modified.`,
      `- Read files with \`read_file\`, search with \`grep\`, and list files with \`glob\`. Those four tools are all you have.`,
      `- Nothing else you write is shown to anyone. Finish with one line: how many comments you posted.`
    );
  }
  if (ctx.changedLines > ctx.largeChange) {
    lines.push(`- This change is large (${ctx.changedLines} changed lines). Start with the files that have findings, then the files that handle requests, credentials, queries, commands or file paths.`);
  }
  return lines.join("\n") + "\n";
}

// ---- The audit: /wolfproof-review --all ---------------------------------------------------------

/**
 * Every finding wolfproof reported, for an audit of the whole repository: there is no change, so no
 * group. Blocking first, then by check, so repeats of one check sit together.
 * @param {{ result: object|null, files: string[], root?: string, ignore?: string[], meta?: object }} input
 */
export function auditFindings({ result, files, root = "", ignore = [], meta = {} }) {
  const sorted = sortFindings({ result, diff: "", files, root, ignore, meta });
  const findings = sorted.findings
    .map(({ check, severity, message, locations }) => ({ check, severity, message, locations: locations.map(({ file, line }) => (line ? { file, line } : { file })) }))
    .sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "blocking" ? -1 : 1) || a.check.localeCompare(b.check));
  const count = (s) => findings.filter((f) => f.severity === s).length;
  return {
    meta,
    scan: sorted.scan,
    files: files.length,
    counts: { blocking: count("blocking"), advisory: count("advisory"), ignored: sorted.counts.ignored },
    findings,
    advisoryGroups: advisoryGroups(findings),
  };
}

// A scanner line run per directory names it in parentheses: "checkov (_terraform/dynamodb): 12 finding(s)".
const PLACED = /^([a-z][a-z0-9_ -]*?) \(([^()\n]+)\):\s/i;
const HOW_MANY = /:\s(\d+)\s(?:[a-z]+\s)?finding\(s\)/i;

/**
 * The advisory findings by check and where they are, most first, so the auditor can say where the
 * ones it did not check are, not only how many there are. `place` is the directory a scanner line
 * names, else a file the finding names, else null. `count` is how many findings the line reports
 * ("12 finding(s)"), else its locations in that file, else 1. `findings` are indexes into the list
 * the groups were made from.
 * @param {{check: string, severity: string, message: string, locations: {file: string}[]}[]} findings
 * @returns {{check: string, place: string|null, count: number, findings: number[]}[]}
 */
export function advisoryGroups(findings) {
  const groups = new Map();
  const add = (check, place, n, i) => {
    const key = JSON.stringify([check, place]);
    const g = groups.get(key) || groups.set(key, { check, place, count: 0, findings: [] }).get(key);
    g.count += n;
    if (!g.findings.includes(i)) g.findings.push(i);
  };
  findings.forEach((f, i) => {
    if (f.severity !== "advisory") return;
    const head = String(f.message || "").split("\n")[0];
    const placed = PLACED.exec(head);
    const said = HOW_MANY.exec(head);
    const n = said ? Number(said[1]) : null;
    if (placed) return add(placed[1].trim(), placed[2].trim(), n ?? 1, i);
    const perFile = new Map();
    for (const l of f.locations || []) perFile.set(l.file, (perFile.get(l.file) || 0) + 1);
    if (!perFile.size) return add(f.check, null, n ?? 1, i);
    for (const [file, k] of perFile) add(f.check, file, n !== null && perFile.size === 1 ? n : k, i);
  });
  return [...groups.values()]
    .filter((g) => g.count > 0)
    .sort((a, b) => b.count - a.count || a.check.localeCompare(b.check) || String(a.place ?? "").localeCompare(String(b.place ?? "")));
}

/**
 * The auditor's instructions, with this run's paths and limits after them.
 * @param {string} agentMd the agent file, front matter included
 */
export function buildAuditPrompt(agentMd, ctx) {
  const lines = [
    stripFrontMatter(agentMd).trim(),
    "",
    "## This run",
    "",
    `- The repository: \`${ctx.codeDir}\`, at commit ${ctx.head}, with any uncommitted changes to its files. Read files there.`,
    `- Its tracked files, one per line: \`${ctx.filesPath}\` (${ctx.fileCount} files).`,
    `- wolfproof's findings: \`${ctx.findingsPath}\`.`,
    `- The rulebook: \`${ctx.rulebookPath}\`.`,
    `- At most ${ctx.maxFindings} findings of your own reading, under "Not from a scanner".`,
  ];
  if (ctx.scanNote) lines.push(`- ${ctx.scanNote} Say so at the top of the report.`);
  if (ctx.fileCount > ctx.largeRepo) {
    lines.push(`- This repository is large (${ctx.fileCount} files). Start with the files that have findings, then the entry points: routes, handlers, authentication, and code that builds queries, commands, file paths or URLs.`);
  }
  return lines.join("\n") + "\n";
}

// ---- The pull-request hook (scripts/pr-hook.mjs) ----------------------------------------------

/** The file in a repository's git directory that records the last local review: { head, base }. */
export const STAMP = "wolfproof-review.json";

/** The directory, under the system's temporary directory, where a local review of this repository
 * keeps its inputs. One per repository, named by a hash of its root. */
export function localDirName(repoRoot) {
  return `wolfproof-review-${createHash("sha256").update(repoRoot).digest("hex").slice(0, 12)}`;
}

/**
 * Whether a shell command opens a pull request with `gh pr create` (or its alias `gh pr new`), and the
 * base it names with --base or -B. null when it does not open one.
 * @returns {{base: string|null}|null}
 */
export function prCreate(command) {
  const m = /(?:^|[\s;&|(`])gh\s+pr\s+(?:create|new)(?=\s|$|[;&|)`])/.exec(String(command));
  if (!m) return null;
  // Only this command's own arguments: up to the next command on the line. As words, the way the
  // shell splits them, so a `;` or a `--base` inside a quoted --title is part of the title.
  const words = shellWords(command.slice(m.index + m[0].length));
  // gh's flags that take a value, so that a value such as `--title -B` is not read as a flag. The
  // last --base wins, as in gh.
  const LONG = /^--(?:assignee|base|body|body-file|head|label|milestone|project|recover|repo|reviewer|template|title)$/;
  const SHORT = "aBbFHlmprRTt";
  let base = null;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w === "--") break;
    if (w.startsWith("--")) {
      if (w.startsWith("--base=")) base = w.slice("--base=".length);
      else if (LONG.test(w)) {
        const value = words[++i];
        if (w === "--base") base = value ?? null;
      }
    } else if (/^-[A-Za-z]/.test(w)) {
      // Shorthands, which gh lets you run together: -dB develop, -Bdevelop, -B=develop.
      for (let j = 1; j < w.length; j++) {
        if (!SHORT.includes(w[j])) continue;
        const value = j + 1 < w.length ? w.slice(j + 1).replace(/^=/, "") : words[++i];
        if (w[j] === "B") base = value ?? null;
        break;
      }
    }
  }
  return { base: base || null };
}

/** The words of the first command in a shell command line: split on unquoted blanks, with quotes and
 * backslashes removed, up to the first `;`, `&&`, `||`, `|` or newline outside quotes. */
export function shellWords(text) {
  const s = String(text);
  const words = [];
  let word = null;
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else word += c;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "\\" && i + 1 < s.length && '"\\$`\n'.includes(s[i + 1])) word += s[++i];
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      word ??= "";
    } else if (c === "\\" && i + 1 < s.length) {
      if (s[i + 1] !== "\n") word = (word ?? "") + s[i + 1];
      i++;
    } else if (c === ";" || c === "\n" || c === "|" || (c === "&" && s[i + 1] === "&")) {
      break;
    } else if (/\s/.test(c)) {
      if (word !== null) words.push(word);
      word = null;
    } else {
      word = (word ?? "") + c;
    }
  }
  if (word !== null) words.push(word);
  return words;
}

/** Whether a review against `reviewed` covers a pull request into `requested`. Both must be named:
 * the hook resolves a pull request with no --base to the repository's default branch first. */
export function sameBase(reviewed, requested) {
  if (!reviewed || !requested) return false;
  const short = (b) => String(b).replace(/^(?:refs\/remotes\/|refs\/heads\/)?(?:origin\/)?/, "");
  return short(reviewed) === short(requested);
}

// ---- Finding wolfproof for a local review (review.mjs local) ----------------------------------

/** Where `/wolfproof-review --setup` installs wolfproof, one folder per release tag. */
export function setupRoot(home) {
  return path.join(home, ".wolfproof-review", "wolfproof");
}

const tagParts = (t) => (/^v(\d+)\.(\d+)\.(\d+)$/.exec(t) || []).slice(1).map(Number);
const newerFirst = (a, b) => {
  const [x, y] = [tagParts(a), tagParts(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i] - x[i];
  return 0;
};

/**
 * Which copy `--setup` installed a local review should run: the plugin's pinned tag when it is there,
 * else the newest other one, with a warning that it is not the pinned release. `installed` is the tags
 * with a finished install under setupRoot. Null when there is none.
 * @returns {{tag: string, warn?: string} | null}
 */
export function pickSetupCopy(installed, pinned) {
  const tags = installed.filter((t) => tagParts(t).length === 3).sort(newerFirst);
  if (tags.includes(pinned)) return { tag: pinned };
  if (!tags.length) return null;
  return {
    tag: tags[0],
    warn: `wolfproof ${tags[0]} ran, from an earlier /wolfproof-review --setup, but this plugin pins ${pinned}. Run /wolfproof-review --setup to install ${pinned}.`,
  };
}

/**
 * How a local review runs wolfproof: the project's own install first, the version the project chose,
 * then WOLFPROOF_BIN, then the copy `/wolfproof-review --setup` installed. WOLFPROOF_BIN names
 * wolfproof's bin/validate.mjs, its package directory, or a command on PATH such as `wolfproof`. A
 * relative path is taken from `cwd`, the directory the review was started in, and comes back absolute,
 * because wolfproof runs from the repository's top, which can be another directory. `fs` is
 * { exists(p), isDir(p) }, passed in for the tests. `setup` is { root, pinned, installed }: setupRoot,
 * the plugin's pinned tag, and the tags installed there.
 * @returns {{file: string, args: string[], via: string, warn?: string} | {note: string}}
 *   `file` and `args` for spawnSync, with "." and "--json" still to add; or why it does not run.
 */
/** How long a review lets wolfproof run before it stops it: WOLFPROOF_REVIEW_SCAN_TIMEOUT, in whole
 * seconds, else 45 minutes, the time the scan job in CI is given. The scan runs the project's tests
 * and builds, and a large repository took more than the 15 minutes this once was, with no way to
 * raise it. A value that is not a whole number of seconds is an error, not the default: a typo would
 * otherwise put back the limit it was set to raise. */
export const SCAN_TIMEOUT_DEFAULT_S = 45 * 60;
export function scanTimeout(env) {
  const raw = env.WOLFPROOF_REVIEW_SCAN_TIMEOUT;
  if (raw === undefined || raw === "") return { ms: SCAN_TIMEOUT_DEFAULT_S * 1000 };
  const s = String(raw).trim();
  if (!/^[1-9]\d{0,5}$/.test(s)) return { error: `WOLFPROOF_REVIEW_SCAN_TIMEOUT is ${JSON.stringify(String(raw))}; it is how long the scan may run, in whole seconds from 1 to 999999` };
  return { ms: Number(s) * 1000 };
}

/** Minutes or seconds, as a person reads a limit. */
function span(ms) {
  const s = Math.round(ms / 1000);
  return s % 60 === 0 ? `${s / 60} minute${s === 60 ? "" : "s"}` : `${s} second${s === 1 ? "" : "s"}`;
}

/** Whether this repository has a commit by you, and so whether a local review may run wolfproof in it
 * without asking. wolfproof runs a repository's code, and on this machine that code can reach your
 * files, your keychain and your tokens. "You" is user.email in your own git config, global or system,
 * never the repository's: a repository that arrives with its own .git could name anyone there. Your
 * commit is one HEAD reaches whose author is that address, whole and in any case. When that cannot be
 * told (no user.email, git fails) the answer is no, with the reason. This catches the ordinary case,
 * a repository someone else wrote and you cloned. It is not a defence against one built to pass it:
 * an author's address is whatever its committer wrote. `run(args)` returns git's stdout, or null when
 * git did not exit 0. */
export function ownRepository(run) {
  const email = (run(["config", "--global", "--includes", "user.email"]) ?? run(["config", "--system", "--includes", "user.email"]) ?? "").trim();
  if (!email) return { own: false, why: "your git config names no user.email, so whether you wrote any of this repository could not be told" };
  const hit = run(["log", "-1", "--format=%H", "--fixed-strings", "--regexp-ignore-case", `--author=<${email}>`, "HEAD", "--"]);
  if (hit === null) return { own: false, why: "git could not read this repository's history, so whether you wrote any of it could not be told" };
  if (!hit.trim()) return { own: false, why: "no commit in this branch's history is by you (the user.email in your git config)" };
  return { own: true };
}

/** What a local review says in place of running wolfproof, in a repository with no commit by you. */
export function heldNote(why) {
  return (
    `wolfproof did not run: ${why}. wolfproof runs a repository's code: its tests, CodeQL's build of it when ` +
    `CodeQL is on, the Terraform providers and data "external" programs its configuration names, and its own ` +
    `node_modules/wolfproof if it has one. On this machine that code can reach your files, keychain and tokens. ` +
    `Review a repository you did not write in CI, with wolfproof-review's workflow, not here. There are no scanner ` +
    `findings; the review uses the rulebook alone. If the repository is yours, or you accept running its code ` +
    `here, run /wolfproof-review again with --trust.`
  );
}

/** Why wolfproof gave the review no result, from what spawnSync returned. */
export function scanNote(r, via, timeoutMs) {
  const head = `wolfproof, from ${via},`;
  const tail = "so there are no scanner findings; the review uses the rulebook alone.";
  if (r.error?.code === "ENOENT") return `${head} did not produce a result (it was not found), ${tail}`;
  if (r.error?.code === "ETIMEDOUT")
    return `${head} did not finish within ${span(timeoutMs)} and was stopped, ${tail} Set WOLFPROOF_REVIEW_SCAN_TIMEOUT to a longer time, in seconds, to let it finish.`;
  return `${head} did not produce a result (exit ${r.status}${r.error ? `, ${r.error.code}` : ""}), ${tail}`;
}

export function wolfproofCommand(root, env, fs, node = process.execPath, cwd = process.cwd(), setup = null) {
  const sep = /[\\/]/;
  const own = `${root}/node_modules/wolfproof/bin/validate.mjs`;
  if (fs.exists(own)) return { file: node, args: [own], via: "this project's node_modules/wolfproof" };
  const bin = String(env.WOLFPROOF_BIN || "").trim();
  if (!bin) {
    const copy = setup && pickSetupCopy(setup.installed, setup.pinned);
    if (copy) {
      const out = { file: node, args: [path.join(setup.root, copy.tag, "bin", "validate.mjs")], via: `/wolfproof-review --setup (wolfproof ${copy.tag})` };
      return copy.warn ? { ...out, warn: copy.warn } : out;
    }
    return {
      note:
        "wolfproof is not installed in this project (node_modules/wolfproof), WOLFPROOF_BIN is not set, and /wolfproof-review --setup " +
        "has not been run, so there are no scanner findings; the review uses the rulebook alone. Run /wolfproof-review --setup " +
        "to install wolfproof for every project on this machine.",
    };
  }
  if (!sep.test(bin)) return { file: bin, args: [], via: `WOLFPROOF_BIN (${bin} on PATH)` };
  const abs = path.resolve(cwd, bin.startsWith("~/") && env.HOME ? `${env.HOME}${bin.slice(1)}` : bin);
  if (!fs.exists(abs)) {
    return { note: `WOLFPROOF_BIN is set to ${bin}, which does not exist, so there are no scanner findings; the review uses the rulebook alone.` };
  }
  if (fs.isDir(abs)) {
    const inside = path.join(abs, "bin", "validate.mjs");
    if (!fs.exists(inside)) {
      return { note: `WOLFPROOF_BIN is set to the directory ${bin}, which has no bin/validate.mjs, so there are no scanner findings; the review uses the rulebook alone.` };
    }
    return { file: node, args: [inside], via: `WOLFPROOF_BIN (${bin})` };
  }
  if (/\.(?:mjs|cjs|js)$/.test(abs)) return { file: node, args: [abs], via: `WOLFPROOF_BIN (${bin})` };
  return { file: abs, args: [], via: `WOLFPROOF_BIN (${bin})` };
}
