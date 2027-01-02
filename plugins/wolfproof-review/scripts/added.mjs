// Which findings a change adds: wolfproof's result for the head compared with its result for the merge
// base. Pure: no network and no files.
//
// wolfproof's `records` hold one entry per finding with an ID that stays the same when other lines of the
// file change. A finding with no ID, of a check that did not finish at the base, or in a file the base's
// scan did not read, is never called old: it stays where the changed lines put it.

import { ignoredBy, onChangedLine, parseDiff, unquote } from "./lib.mjs";

const isRecord = (r) =>
  r && typeof r === "object" && typeof r.id === "string" && r.id && typeof r.check === "string" && (r.file == null || typeof r.file === "string") && (r.line == null || (Number.isInteger(r.line) && r.line > 0));
const recordsOf = (result) => result.records.filter(isRecord).map((r) => ({ id: r.id, check: r.check, file: r.file ?? null, line: r.line ?? null, blocking: r.blocking !== false, known: r.known === true, reviewed: r.reviewed === true }));

/** Whether a finding counts against the project: not an advisory, and not set aside by a review or a snapshot. */
const counts = (r) => r.blocking && !r.known && !r.reviewed;
const stateOf = (r) => (r.reviewed ? "reviewed" : r.known ? "known" : r.blocking ? "blocking" : "advisory");

/**
 * What the diff does to the base's files: the name each renamed file has now, and for each file, under its
 * new name, the runs of old lines that were taken out and how many were put in their place.
 */
export function baseSide(diff) {
  const renames = new Map();
  const edits = new Map();
  let oldName = null;
  let from = null;
  let list = null;
  let oldLeft = 0;
  let newLeft = 0;
  let at = 0;
  let run = null;
  for (const line of String(diff || "").split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      const c = line[0];
      if (c === " " && oldLeft > 0 && newLeft > 0) {
        oldLeft--, newLeft--, at++;
        run = null;
        continue;
      }
      if ((c === "-" && oldLeft > 0) || (c === "+" && newLeft > 0)) {
        if (!run) list?.push((run = { at, removed: 0, added: 0 }));
        if (c === "-") oldLeft--, at++, run.removed++;
        else newLeft--, run.added++;
        continue;
      }
      if (c === "\\") continue;
      // A body shorter than its header promised: git never writes one. Read the line as a header.
      oldLeft = newLeft = 0;
      list = null;
    }
    const name = (prefix) => unquote(line.slice(prefix.length).replace(/\t$/, ""));
    if (line.startsWith("diff --git ")) oldName = from = list = null;
    else if (line.startsWith("rename from ")) from = name("rename from ");
    else if (line.startsWith("rename to ") && from !== null) renames.set(from, name("rename to "));
    else if (line.startsWith("--- ")) oldName = name("--- ").replace(/^a\//, "");
    else if (line.startsWith("+++ ")) {
      const target = name("+++ ");
      // A deleted file keeps its old name: nothing at the head has it.
      const file = target === "/dev/null" ? oldName : target.replace(/^b\//, "");
      if (!edits.has(file)) edits.set(file, []);
      list = edits.get(file);
    } else {
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (!hunk) continue;
      oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
      newLeft = hunk[3] === undefined ? 1 : Number(hunk[3]);
      // With no old lines the header names the line the new ones come after.
      at = Number(hunk[1]) + (oldLeft === 0 ? 1 : 0);
      run = null;
    }
  }
  return { renames, edits };
}

/** Where a line of the base is at the head, or null when the change took it out or rewrote it. */
export function movedLine(edits, line) {
  let shift = 0;
  for (const e of edits || []) {
    if (line >= e.at + e.removed) shift += e.added - e.removed;
    else if (line >= e.at) return null;
  }
  return line + shift;
}

// Where `part` stands between colons in an ID, or at its end: the last such place, since what comes
// before a file (a rule's name, a route) could be spelled the same.
function placeIn(id, part) {
  for (let i = id.lastIndexOf(part); i > 0; i = id.lastIndexOf(part, i - 1)) {
    if (id[i - 1] === ":" && /^(?::|#\d+$|$)/.test(id.slice(i + part.length))) return i;
  }
  return -1;
}

const swapped = (id, part, to) => {
  const i = placeIn(id, part);
  return i < 0 ? id : id.slice(0, i) + to + id.slice(i + part.length);
};

const isSecret = (r) => r.id.startsWith("secret:") && r.file !== null && r.line !== null && r.id.endsWith(`:${r.file}:${r.line}`);

/** The ID a finding of the base would have at the head, or null when its line is no longer there. */
function idAtHead(r, { renames, edits }) {
  const file = r.file === null ? null : (renames.get(r.file) ?? r.file);
  if (isSecret(r)) {
    const line = movedLine(edits.get(file), r.line);
    return line === null ? null : `${r.id.slice(0, -`:${r.file}:${r.line}`.length)}:${file}:${line}`;
  }
  if (file === null) return r.id;
  const id = swapped(r.id, r.file, file);
  // quality:patch:<test>:<the module it patches>: two files in one ID.
  const second = r.id.startsWith("quality:") ? r.id.slice(placeIn(r.id, r.file) + r.file.length + 1) : "";
  return renames.has(second) ? swapped(id, second, renames.get(second)) : id;
}

/** Findings on identical lines of one file are <id>, <id>#2, ...: the same finding, counted. */
function withoutNumber(ids) {
  const all = new Set(ids);
  return (id) => {
    const plain = id.replace(/#\d+$/, "");
    return all.has(plain) ? plain : id;
  };
}

/** What a finding is, whatever file it is in: for one that moved with its code. */
const wherever = (r) => (r.file === null ? null : isSecret(r) ? r.id.slice(0, -`:${r.file}:${r.line}`.length) : swapped(r.id.replace(/#\d+$/, ""), r.file, ""));

/** How a check ended in a result: null when it finished, and otherwise what happened. */
function unfinished(result, check) {
  const row = result.summary.find((s) => s?.check === check);
  if (!row) return "is not in that scan";
  if (row.crashed) return "crashed";
  if (row.couldNotRun) return "did not finish";
  return row.ran || row.notApplicable != null ? null : "did not run";
}

/** The files a scan says it did not read, as a question about one file. */
function unreadIn(result) {
  const files = new Set((result.skippedFiles || []).map((s) => String(s?.file)));
  const dirs = (result.unreadDirectories || []).map((d) => String(d?.dir));
  return (file) => file !== null && (files.has(file) || dirs.some((d) => d === "." || file.startsWith(`${d}/`)));
}

// ---- A finding's text and its record are two lists ---------------------------------------------------

// The labels wolfproof's texts start with that are not the check's own name in `records`.
const CHECK = { dependencies: "check_dependencies", "workload identity": "check_auth_posture", "code quality": "code_quality", "artifact presence": "artifact_presence" };
const checkOfText = (f) => {
  const label = f.check.replace(/\s*\(.*$/, "").toLowerCase();
  return CHECK[label] || label;
};
const PACKAGE = /^[a-z_ ]+: [^\s:]+\/[^\s:]+@/i;

/** The texts that can be this record's. Several different ones mean nobody can say which it is. */
function textsFor(r, texts) {
  if (r.known || r.reviewed) return [];
  const mine = texts.filter((t) => t.check === r.check && t.blocking === r.blocking);
  const advisory = /^dependencies:([^:]+\/.+):([^:]+)$/.exec(r.id);
  if (advisory) return mine.filter((t) => t.message.includes(` ${advisory[1]}@`) && t.message.split(/[^A-Za-z0-9-]+/).includes(advisory[2]));
  const named = mine.filter((t) => t.locations.some((l) => l.file === r.file) && !(r.id.startsWith("dependencies:") && PACKAGE.test(t.message)));
  if (r.line !== null) {
    const words = new RegExp(`\\bline ${r.line}\\b`);
    const exact = named.filter((t) => t.locations.some((l) => l.file === r.file && l.line === r.line) || words.test(t.message));
    if (exact.length) return exact;
  }
  return named.filter((t) => t.locations.every((l) => l.file !== r.file || l.line === null));
}

/**
 * Pairs wolfproof's texts with its records. `text` is set on a record only when every text that could be
 * its own says the same. `rest` are the texts to treat by the lines they name: those without a record,
 * those with a record that was not compared, and those of a group with fewer records than texts.
 */
function pair(records, findings) {
  // Word for word the same, and as heavy: one text with so many copies, since nothing tells them apart.
  const byText = new Map();
  for (const f of findings) {
    const key = JSON.stringify([f.severity, f.message]);
    const t = byText.get(key);
    if (t) t.findings.push(f);
    else byText.set(key, { findings: [f], message: f.message, locations: f.locations, check: checkOfText(f), blocking: f.severity === "blocking", records: [] });
  }
  const texts = [...byText.values()];
  for (const r of records) {
    r.texts = textsFor(r, texts);
    for (const t of r.texts) t.records.push(r);
  }
  for (const r of records) {
    const [t] = r.texts;
    r.text = r.texts.length === 1 ? { check: t.findings[0].check, message: t.message, shared: t.findings.length < t.records.length } : null;
  }
  // Every copy needs a record of its own, in the whole group of texts and records that could be each other's.
  const owner = new Map();
  const claim = (t, tried) => {
    const own = t.records.find((r) => !owner.has(r)) || t.records.find((r) => owner.get(r) !== t && !tried.has(r) && tried.add(r) && claim(owner.get(r), tried));
    if (own) owner.set(own, t);
    return Boolean(own);
  };
  const short = new Set(texts.filter((t) => !t.findings.every(() => claim(t, new Set()))));
  const rest = new Set();
  const seen = new Set();
  for (const first of texts) {
    if (seen.has(first)) continue;
    const group = [first];
    seen.add(first);
    for (const t of group) {
      for (const r of t.records) {
        if (seen.has(r)) continue;
        seen.add(r);
        for (const other of r.texts) if (!seen.has(other)) seen.add(other), group.push(other);
      }
    }
    const all = group.some((t) => short.has(t));
    for (const t of group) if (all || t.records.some((r) => r.state === "unknown")) for (const f of t.findings) rest.add(f);
  }
  // In the order the findings came in.
  return findings.filter((f) => rest.has(f));
}

// ---- The comparison ----------------------------------------------------------------------------------

const unusable = (result, which) => {
  if (!result || typeof result !== "object") return `the scan of ${which} gave no result to use`;
  if (result.error || result.configError) return `the scan of ${which} stopped early`;
  if (!Array.isArray(result.records) || !Array.isArray(result.summary)) return `the scan of ${which} gives no finding an ID`;
  return null;
};

/**
 * @param {{head: object|null, base: object|null, diff: string, sorted: object, ignore?: string[]}} input
 *   head, base: wolfproof's results; sorted: sortFindings' output for the head
 * @returns {{status: "compared"|"not-compared", why?: string, entries?: object[], gone?: object[], notCompared?: object[], rest?: object[]}}
 *   entries: one per finding of the head with an ID. `state` is added, worse (blocks now, did not at the
 *   base), lighter (blocked at the base, does not now), before or unknown. `places` has every place it can
 *   be at, and `count` how many of them it stands for.
 */
export function compare({ head, base, diff, sorted, ignore = [] }) {
  const reason = unusable(head, "this change") || unusable(base, "the base");
  if (reason) return { status: "not-compared", why: reason };

  const isIgnored = ignoredBy(ignore);
  const side = baseSide(diff);
  const changed = parseDiff(diff);
  const nowNamed = (f) => side.renames.get(f) ?? f;
  // The base's scan knows a file by the name it had there, and that name says which folder it was in.
  const oldNames = new Map([...side.renames].map(([from, to]) => [to, from]));
  const notReadAtBase = unreadIn(base);
  const unreadAtBase = (f) => notReadAtBase(oldNames.get(f) ?? f);
  const unreadAtHead = unreadIn(head);
  const here = recordsOf(head).filter((r) => r.file === null || !isIgnored(r.file));
  const there = recordsOf(base)
    .filter((r) => r.file === null || !isIgnored(nowNamed(r.file)))
    .map((r) => ({ ...r, as: idAtHead(r, side) }));

  const ended = new Map();
  const atBase = (check) => {
    if (!ended.has(check)) ended.set(check, unfinished(base, check));
    return ended.get(check);
  };
  const groups = new Map();
  const group = (key) => groups.get(key) || groups.set(key, { head: [], base: [] }).get(key);
  const headKey = withoutNumber(here.map((r) => r.id));
  const baseKey = withoutNumber(there.map((r) => r.as).filter((id) => id !== null));
  for (const r of here) {
    r.touched = onChangedLine(changed, r.file, r.line);
    if (atBase(r.check) || unreadAtBase(r.file)) r.state = "unknown";
    else group(headKey(r.id)).head.push(r);
  }
  // One whose line was rewritten is a group of its own: nothing at the head is the same finding.
  for (const r of there) group(r.as === null ? r : baseKey(r.as)).base.push(r);

  const gone = [];
  const unclear = [];
  for (const { head: h, base: b } of groups.values()) {
    const more = h.length - b.length;
    if (more < 0) gone.push(...b.slice(h.length));
    const rise = h.filter(counts).length - b.filter(counts).length;
    const fresh = h.filter((r) => r.touched);
    if (more > 0 && b.length && fresh.length !== more) {
      // Identical lines, and the diff does not say which is the new one: every place is named.
      for (const r of h) r.state = "unclear";
      const worse = Math.max(0, rise - more);
      unclear.push({ of: h, state: "added", count: more, as: rise > 0 ? "blocking" : stateOf(h.find((r) => !counts(r)) || h[0]) });
      if (worse) unclear.push({ of: h, state: "worse", count: worse, as: "blocking" });
      if (rise < 0) unclear.push({ of: h, state: "lighter", count: -rise, as: stateOf(h.find((r) => !counts(r))) });
      const old = h.filter(counts).length - Math.min(more, Math.max(0, rise)) - worse;
      if (old > 0) unclear.push({ of: h, state: "before", count: old, as: "blocking" });
      continue;
    }
    const added = new Set(more > 0 ? (b.length ? fresh : h) : []);
    const kept = h.filter((r) => !added.has(r));
    for (const r of added) r.state = "added";
    for (const r of kept) r.state = "before";
    const risen = kept.filter(counts).length - b.filter(counts).length;
    const pairs = kept.map((r, i) => [r, b[i]]);
    if (risen > 0) {
      const up = pairs.filter(([r, was]) => counts(r) && was && !counts(was));
      for (const [r, was] of up.slice(0, risen)) (r.state = "worse"), (r.was = stateOf(was));
    }
    // One that is gone is counted as that, and can be the one that blocked.
    const fallen = -risen - Math.max(0, -more);
    if (fallen > 0) {
      const down = pairs.filter(([r]) => !counts(r)).sort(([, x], [, y]) => counts(y) - counts(x));
      for (const [r] of down.slice(0, fallen)) r.state = "lighter";
    }
  }

  // Moved with its code: the same finding is gone from another file.
  const left = gone.filter((r) => r.file !== null);
  for (const r of here) {
    if (r.state !== "added" || r.file === null) continue;
    const i = left.findIndex((g) => g.check === r.check && nowNamed(g.file) !== r.file && wherever(g) === wherever(r));
    if (i >= 0) r.movedFrom = left.splice(i, 1)[0].file;
  }

  const rest = pair(here, sorted.findings);
  const place = (r) => ({ file: r.file, line: r.line, touched: r.touched, inChange: r.file !== null && changed.has(r.file) });
  const entry = (r) => ({ id: r.id, check: r.check, text: r.text });
  const entries = [
    ...here.filter((r) => r.state !== "unclear").map((r) => ({ ...entry(r), state: r.state, count: 1, as: stateOf(r), places: [place(r)], ...(r.was ? { was: r.was } : {}), ...(r.movedFrom ? { movedFrom: r.movedFrom } : {}) })),
    ...unclear.map(({ of, state, count, as }) => ({ ...entry(of[0]), state, count, as, places: of.map(place) })),
  ];

  const tally = new Map();
  for (const r of gone) if (!atBase(r.check) && !unfinished(head, r.check) && !(r.file !== null && unreadAtHead(nowNamed(r.file)))) tally.set(r.check, (tally.get(r.check) || 0) + 1);
  const notCompared = [...new Set(here.filter((r) => r.state === "unknown").map((r) => r.check))].map((check) => ({ check, why: atBase(check) || "a file was not read" }));
  return { status: "compared", entries, gone: [...tally].map(([check, count]) => ({ check, count })), notCompared, rest };
}
