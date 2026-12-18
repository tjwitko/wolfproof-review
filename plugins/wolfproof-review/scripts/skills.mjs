// The agent files a pull request touches, checked with NVIDIA SkillSpector's model stage, as advisory
// comments. Nothing here fails a build.
//
// Three parts, each usable alone:
//   planUnits    which directories to scan: each skill, plugin or agent directory the change touches
//   stageUnit    a copy of one, made so that SkillSpector's model reads every file in it
//   readReport   what one SkillSpector report says, and what it leaves unchecked
//
// Only SkillSpector's semantic findings (SDI, SQP, SSD) at HIGH or CRITICAL are reported. Its overall
// verdict and its static findings are not: measured on 53 skills, the static layer flagged 9 of 27
// legitimate ones and caught 10 of 26 planted, while the semantic findings at HIGH or CRITICAL caught
// 26 of 26 and flagged none of the 27.
//
// A scan that did not cover everything says so, never nothing. Two things SkillSpector does not
// record are checked here instead: a file whose path has a segment starting with "." is never sent
// to its model, and its scope exclusions (a skipped directory, a link) leave its completeness at 100%.

import { closeSync, copyFileSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { code, onChangedLine, unquote } from "./lib.mjs";

// The release measured, by the commit its tag points to. The workflow checks out this commit and
// installs from its uv.lock, so every dependency is pinned by hash.
export const SKILLSPECTOR = {
  repository: "NVIDIA/SkillSpector",
  version: "2.13.9",
  commit: "9af01233e8f77a83c230829787e243e56d5c24e7",
};

// The model the check is treated as measured with, and where: 26 planted and 27 legitimate skills, one
// run each, on Anthropic's own API. Any other model, or any other endpoint, is not, though the page
// below compares two more on the same skills.
export const SKILLS_MEASURED = { provider: "anthropic", model: "claude-sonnet-5-5" };
// The page that compares models on the planted and legitimate test skills, linked from the summary when
// another model or endpoint ran. The summary is posted in other repositories, so the link is absolute.
export const SKILLS_MODELS_PAGE = "https://github.com/tjwitko/wolfproof-review/blob/main/docs/skillspector-models.md";

export const SEMANTIC = /^(SDI|SQP|SSD)-\d+$/;
export const REPORTED = new Set(["HIGH", "CRITICAL"]);
export const SEMANTIC_ANALYZERS = ["semantic_developer_intent", "semantic_quality_policy", "semantic_security_discovery"];
// At most this many directories are scanned for one pull request; the rest are listed as not checked.
export const MAX_UNITS = 8;
// A directory with more than this many bytes of files is not copied or scanned.
export const MAX_UNIT_BYTES = 50 * 1024 * 1024;
// Inline comments from one run; further findings are listed in the summary.
export const MAX_SKILL_COMMENTS = 10;

// ---- Which files are agent files ---------------------------------------------------------------
//
// wolfproof's factory-mode list (lib/factory.mjs AGENT_FILES), and two more kinds: a directory with a
// SKILL.md, and a Claude Code plugin's own files. test/skills.test.mjs pins the names.

const AGENT_NAMES = ["agents.md", "agents.override.md", "agent.md", "claude.md", "claude.local.md", "gemini.md", ".mcp.json", ".cursorrules"];
const AGENT_DIRS = [".claude", ".cursor", ".gemini", ".codex", ".agents"];
const GITHUB_DIRS = ["instructions", "prompts", "agents", "chatmodes", "skills", "hooks"];
const AGENT_PATHS = [".github/copilot-instructions.md", ".vscode/mcp.json"];
const PLUGIN_PARTS = ["skills", "agents", "commands", "hooks", ".claude-plugin"];
// What a skill at the repository's top is made of, besides SKILL.md: the folders skills bundle.
const TOP_SKILL_PARTS = ["scripts", "references", "assets"];

// Trees SkillSpector skips, and .git. They are not copied, and a unit that has one says so.
const SKIPPED_TREES = ["node_modules", "venv", ".venv", "__pycache__", ".tox", ".pytest_cache", ".git"];

const lower = (s) => String(s).normalize("NFC").toLowerCase();
const dirOf = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const join = (a, b) => (a ? `${a}/${b}` : b);
const ancestors = (p) => {
  const out = [];
  for (let d = dirOf(p); ; d = dirOf(d)) {
    out.push(d);
    if (!d) return out;
  }
};

/**
 * The directories to scan for a change.
 * @param {{changed: string[], files: string[], ignore?: (p: string) => boolean}} o
 *   changed: paths the change adds, modifies or renames to, from the repository's top; files: every
 *   path in the repository at the change's head.
 * @returns {{units: Array<{root: string, kind: string, files?: string[], changed: string[]}>, over: Array<{root: string, kind: string, changed: string[]}>}}
 *   kind is skill (a directory with SKILL.md), plugin (one with .claude-plugin/plugin.json), dir (an
 *   agent directory such as .claude) or files (the agent files of one directory, such as CLAUDE.md).
 */
export function planUnits({ changed, files, ignore = () => false }) {
  const byLower = new Map(files.map((f) => [lower(f), f]));
  const has = (p) => byLower.has(lower(p));
  const skillAt = (d) => has(join(d, "SKILL.md"));
  const pluginAt = (d) => has(join(d, ".claude-plugin/plugin.json"));
  const units = new Map();
  const add = (key, unit, p) => {
    const u = units.get(key) || { ...unit, changed: [] };
    u.changed.push(p);
    units.set(key, u);
  };
  for (const p of changed) {
    // A deleted file counts for the directory it leaves: taking a line out of a skill changes it.
    if (ignore(p)) continue;
    const parts = lower(p).split("/");
    // A skill or plugin at the repository's top is the repository: only its own parts count, and
    // only they are copied, so a change to src/ plans nothing and src/ is never sent.
    const skill = ancestors(p).find((d) => skillAt(d) && (d || TOP_SKILL_PARTS.includes(parts[0]) || parts.join("/") === "skill.md"));
    if (skill !== undefined) {
      add(`skill:${skill}`, { root: skill, kind: "skill", ...(skill ? {} : { only: ["skill.md", ...TOP_SKILL_PARTS] }) }, p);
      continue;
    }
    const plugin = ancestors(p).find((d) => pluginAt(d) && PLUGIN_PARTS.includes(lower(p.slice(d ? d.length + 1 : 0)).split("/")[0]));
    if (plugin !== undefined) {
      add(`plugin:${plugin}`, { root: plugin, kind: "plugin", ...(plugin ? {} : { only: [...PLUGIN_PARTS, ".mcp.json"] }) }, p);
      continue;
    }
    const segs = p.split("/");
    const at = parts.findIndex((s, i) => i < parts.length - 1 && (AGENT_DIRS.includes(s) || s === ".claude-plugin"));
    const gh = parts.findIndex((s, i) => s === ".github" && i < parts.length - 2 && GITHUB_DIRS.includes(parts[i + 1]));
    const first = [at, gh === -1 ? -1 : gh + 1].filter((i) => i >= 0).sort((a, b) => a - b)[0];
    if (first !== undefined) {
      const root = segs.slice(0, first + 1).join("/");
      add(`dir:${root}`, { root, kind: "dir" }, p);
      continue;
    }
    const tail2 = parts.slice(-2).join("/");
    if (AGENT_NAMES.includes(parts[parts.length - 1]) || AGENT_PATHS.includes(tail2)) {
      const root = AGENT_PATHS.includes(tail2) ? segs.slice(0, -2).join("/") : dirOf(p);
      add(`files:${root}`, { root, kind: "files" }, p);
    }
  }
  // A files unit is every agent file of its directory at the head, so each is read with the others.
  for (const u of units.values()) {
    if (u.kind !== "files") continue;
    u.files = files
      .filter((f) => {
        const rel = u.root ? (lower(f).startsWith(lower(u.root) + "/") ? f.slice(u.root.length + 1) : null) : f;
        if (rel === null) return false;
        const rp = lower(rel).split("/");
        return (rp.length === 1 && AGENT_NAMES.includes(rp[0])) || (rp.length === 2 && AGENT_PATHS.includes(rp.join("/")));
      })
      .sort();
  }
  // What the head still has: a unit whose files are all gone has nothing to scan.
  for (const [k, u] of units) {
    const inside = (f) => !u.root || lower(f).startsWith(lower(u.root) + "/");
    if (u.kind === "files" ? !u.files.length : !files.some(inside)) units.delete(k);
  }
  const list = [...units.values()].sort((a, b) => (a.root === b.root ? a.kind.localeCompare(b.kind) : a.root.localeCompare(b.root)));
  return { units: list.slice(0, MAX_UNITS), over: list.slice(MAX_UNITS) };
}

/**
 * The paths a diff touches: parseDiff's files (added, modified or renamed to, on the new side), the
 * new name of a rename with no change, and each file deleted or renamed away, by its old name.
 */
export function changedPaths(diffText, parsed) {
  const out = new Set(parsed.keys());
  const text = String(diffText || "");
  for (const m of text.matchAll(/^rename (?:from|to) (.+)$/gm)) out.add(unquote(m[1]));
  for (const m of text.matchAll(/^--- (.+)\n\+\+\+ \/dev\/null$/gm)) out.add(unquote(m[1].replace(/\t$/, "")).replace(/^a\//, ""));
  return [...out];
}

// ---- A copy SkillSpector's model reads in full -------------------------------------------------

// SkillSpector never sends a file whose path has a segment starting with "." to its model, and does
// not record that it left it out (build_context.py, _is_hidden_path). In the copy each such segment
// gets a "_" in front, so `.claude-plugin/plugin.json` is read as `_.claude-plugin/plugin.json`.
const visible = (rel) =>
  rel
    .split("/")
    .map((s) => (s.startsWith(".") ? `_${s}` : s))
    .join("/");

// SkillSpector sends a .env file to its model with each value replaced, and decides by the name
// (build_context.py, _redact_for_external_model). The copy's _.env would go whole, so the copy is
// written redacted the same way: a NAME= line keeps its name, its value becomes <redacted>.
export function redactEnv(text) {
  // A value that opens a quote and does not close it on its line (a PEM key, a JSON blob) runs on
  // to its closing quote: each line of it becomes <redacted>, so line numbers still match.
  let open = null;
  return String(text)
    .split(/(?<=\n)/)
    .map((line) => {
      const eol = /\r?\n$/.exec(line)?.[0] || "";
      if (open) {
        if (closes(line.slice(0, line.length - eol.length), open, 0)) open = null;
        return `<redacted>${eol}`;
      }
      const m = /^(\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=)(.*?)(\r?\n)?$/.exec(line);
      if (!m) return line;
      const v = m[2].trimStart();
      if ((v[0] === '"' || v[0] === "'") && !closes(v, v[0], 1)) open = v[0];
      return `${m[1]}<redacted>${m[3] || ""}`;
    })
    .join("");
}
// Whether `s` holds an unescaped `q` at or after `from` (a single quote takes no escapes).
function closes(s, q, from) {
  for (let i = from; i < s.length; i++) {
    if (q === '"' && s[i] === "\\") i++;
    else if (s[i] === q) return true;
  }
  return false;
}

// ---- Secrets: kept out of the copy, and out of what is posted ----------------------------------

// Words a name ends in when its value is a credential, as wolfproof's header check reads a name: by
// its last word, split at punctuation and at a capital ("_authToken" ends in "token"), or run
// together with one of these at its end ("authtoken", "apikey").
const CREDENTIAL_WORDS = ["token", "secret", "password", "passwd", "passphrase", "pwd", "auth", "apikey", "key", "credential", "credentials", "cookie"];
export function credentialName(name) {
  const words = String(name)
    .split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
  const last = words[words.length - 1] || "";
  return CREDENTIAL_WORDS.includes(last) || /(token|secret|password|passwd|apikey|authkey)$/.test(last);
}

// A value that only names where the secret comes from, such as ${NPM_TOKEN}, is kept: it says how
// the file works and holds nothing.
// So does a bare $NAME in capitals, and a GitHub Actions expression, ${{ secrets.X }}, that is the
// whole value. $up3rS3cret is a password that starts with $, and ${{ x }}abc holds a literal.
const reference = (v) => /^(?:\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Z_][A-Z0-9_]*|\$\{\{[^}\n]*\}\})$/.test(v.trim());

// A switch is not a secret: always-auth=true says how a file works.
const flag = (v) => /^(true|false|yes|no|on|off|0|1)$/i.test(v.trim());

/**
 * NAME=value lines whose name is a credential's, the value replaced. `colon` also reads NAME: value
 * (INI and YAML); an .npmrc key holds colons itself (//host/:_authToken), so it splits at = only.
 */
function redactAssignments(text, { all = false, colon = false, ident = false } = {}) {
  const line = colon ? /^([ \t]*(?:export[ \t]+)?)([^\s=:#;][^=:\n]*?)([ \t]*[=:][ \t]*)([^\r\n]*)/gm : /^([ \t]*(?:export[ \t]+)?)([^\s=#;][^=\n]*?)([ \t]*=[ \t]*)([^\r\n]*)/gm;
  return String(text).replace(line, (m, lead, name, sep, value) =>
    value && (all || ((credentialName(name.trim()) || (ident && /ident$/i.test(name.trim()))) && !flag(value))) && !reference(value) ? `${lead}${name}${sep}<redacted>` : m,
  );
}
/** "name": "value" pairs whose name is a credential's. */
function redactJsonPairs(text) {
  return String(text).replace(/("([^"\\]*)"\s*:\s*)"((?:[^"\\]|\\.)*)"/g, (m, head, name, value) => (credentialName(name) && !reference(value) ? `${head}"<redacted>"` : m));
}

const lastParts = (rel, n) => lower(rel).split("/").slice(-n).join("/");
/**
 * How a credential file is written into the copy, or null for any other file. Being hidden kept
 * these files from SkillSpector's model; renamed into view they would go to it whole, and the model
 * can quote what it reads. Names are kept, so a finding can still say what the file sets.
 */
export function redactorFor(rel) {
  const r = fileRedactor(rel);
  // A URL's password, in any value of these files: a registry or a proxy given as
  // https://user:password@host is a credential whatever the line is named.
  return r && ((t) => r(t).replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s\/:@"'<>]*):[^\s@\/"'<>]+@/gi, "$1:<redacted>@"));
}
function fileRedactor(rel) {
  const name = lower(rel.split("/").pop());
  if (name === ".env" || name.startsWith(".env.") || name === ".envrc") return redactEnv;
  // npm's and Yarn's `_auth` and `npmAuthIdent` hold user:password, so a name ending in ident counts.
  if (name === ".npmrc") return (t) => redactAssignments(t, { ident: true });
  if (name === ".pypirc" || name === ".yarnrc" || name === ".yarnrc.yml") return (t) => redactAssignments(t, { colon: true, ident: true });
  if (lastParts(rel, 2) === ".docker/config.json") return redactJsonPairs;
  if (lastParts(rel, 2) === ".aws/credentials") return (t) => redactAssignments(t, { all: true });
  if (name === ".netrc" || name === "_netrc") return (t) => String(t).replace(/\b(password|account)(\s+)(\S+)/g, "$1$2<redacted>");
  if (name === ".git-credentials") return (t) => String(t).replace(/^(\w[\w+.-]*:\/\/[^:@\s\/]*):[^@\s]*@/gm, "$1:<redacted>@");
  if (name === ".pgpass") return (t) => String(t).replace(/^((?:[^:\n\\]|\\.)*:(?:[^:\n\\]|\\.)*:(?:[^:\n\\]|\\.)*:(?:[^:\n\\]|\\.)*:).*$/gm, "$1<redacted>");
  return null;
}

// Token shapes, by the prefix each issuer gives its tokens, and private keys.
const TOKEN_SHAPES = [
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bnpm_[A-Za-z0-9]{20,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bAIza[0-9A-Za-z_-]{35}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];
// An AWS secret access key: 40 characters of base64, with upper and lower case and a digit. A commit
// hash is 40 too, and is kept: hex has one case.
const AWS_SECRET = /(?<![A-Za-z0-9/+=])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=])/g;

// Generic rules, for the tokens no list of shapes names: a long run of token characters that
// mixes character classes or is close to random. What is kept: pure hex up to 64 characters
// (commit hashes and digests), and runs made only of words, short words with digits (sha256,
// x86) and short numbers, joined by punctuation (identifiers, file names, host names).
const TOKEN_RUN = /[A-Za-z0-9_\-+\/=.%]{20,}/g;
function entropy(s) {
  const n = new Map();
  for (const c of s) n.set(c, (n.get(c) || 0) + 1);
  let h = 0;
  for (const k of n.values()) h -= (k / s.length) * Math.log2(k / s.length);
  return h;
}
// Whether letters read as a word: some vowels, and no long run of consonants. Random letters
// fail one or the other.
function wordLike(w) {
  const l = w.toLowerCase();
  const vowels = (l.match(/[aeiouy]/g) || []).length;
  return vowels / l.length >= 0.1 && !/[^aeiouy]{6,}/.test(l);
}
// An identifier in camel case (getElementsByTagName, sha256WithRSAEncryption, workerSrc): three
// fifths of the letters outside acronyms are in words, at least six letters are, acronyms hold at
// most two fifths of them, and there are at most two short numbers. A random token breaks into
// fragments, runs of capitals, or many numbers.
function camelWords(p, short = false) {
  const pieces = p.split(/(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])|(?<=[A-Za-z])(?=[0-9])|(?<=[0-9])(?=[A-Za-z])/);
  const numbers = pieces.filter((w) => /^[0-9]/.test(w));
  if (numbers.length > 2 || numbers.some((w) => w.length > 4)) return false;
  const letters = pieces.filter((w) => /^[A-Za-z]/.test(w));
  const acronyms = letters.filter((w) => /^[A-Z]{2,5}$/.test(w));
  const good = letters.filter((w) => /^[A-Za-z][a-z]{2,}$/.test(w) && wordLike(w));
  const len = (l) => l.reduce((n, w) => n + w.length, 0);
  return len(good) >= 0.6 * (len(letters) - len(acronyms)) && len(acronyms) <= 0.4 * len(letters) && len(good) >= (short ? 3 : 6);
}
// One part of a name between punctuation: letters in one case that read as a word (any length
// under 16, where a real word is near-certain), a short code in one case (x86, sha384, utf8), or
// camel case.
const wordPart = (p) =>
  p === "" ||
  (/^[0-9]+$/.test(p) && p.length <= 8) ||
  (/^[a-z]+$|^[A-Z]+$|^[A-Z][a-z]+$/.test(p) && (p.length < 16 || wordLike(p))) ||
  (/^[a-z0-9]+$|^[A-Z0-9]+$/.test(p) && p.length <= 8) ||
  (/^[A-Za-z0-9]+$/.test(p) && camelWords(p, p.length <= 8));
const wordish = (s) => s.split(/[_\-.+=%\/~]+/).every(wordPart);
// A part of a dotted name, a path or a URL that holds a word: three lower-case letters or more,
// after a capital or not, that read as one.
const holdsWord = (seg) => (seg.match(/[A-Z]?[a-z]{3,}/g) || []).some(wordLike);
function looksRandom(s) {
  if (s.length < 20) return false;
  if (/^[0-9a-f]+$/i.test(s) && s.length <= 64) return false;
  if (wordish(s)) return false;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[_\-+\/=.%]/].filter((re) => re.test(s)).length;
  return classes >= 3 || entropy(s) >= 3.5;
}

// A private key, the one secret that spans lines: to its END line, or with none, through the base64
// lines and PEM headers (Proc-Type:, DEK-Info:) after it.
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|(?:\r?\n[ \t]*(?:[A-Za-z0-9+\/=]+|(?:[A-Z][A-Za-z]*(?:-[A-Za-z]+)+|Comment): [^\n]*)?(?=\r?\n|$))*)/g;

/**
 * Text with token shapes, credentials in URLs and headers, and token-like runs replaced by
 * <redacted>, with as many lines as it had: findings are posted by line. A private key becomes one
 * <redacted> a line, its indentation kept, and every other rule reads one line at a time.
 */
export function scrubSecrets(text) {
  const keys = String(text ?? "").replace(PRIVATE_KEY, (m) => m.replace(/[^\r\n]+/g, (line) => `${/^[ \t]*/.exec(line)[0]}<redacted>`));
  return keys
    .split("\n")
    .map(scrubLine)
    .join("\n");
}

function scrubLine(line) {
  let t = line;
  for (const re of TOKEN_SHAPES) t = t.replace(re, "<redacted>");
  // A URL's user:password@, and a query value whose name is a credential's.
  t = t.replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s\/:@<>]*):[^\s@\/<>]+@/gi, "$1:<redacted>@");
  t = t.replace(/([?&;])([^=&\s#<>]{1,80})=([^&\s#<>)"'`]+)/g, (m, sep, name, value) => (credentialName(name) && !reference(value) ? `${sep}${name}=<redacted>` : m));
  // An Authorization header's scheme and credential, in prose or quoted.
  // The credential is encoded: a digit, + / =, or capitals inside it. "Basic Operations" is a heading.
  const encoded = (v) => /[0-9+\/=]/.test(v) || (v.slice(1).match(/[A-Z]/g) || []).length >= 2;
  t = t.replace(/\b(Bearer|Basic)(\s+)(?!<redacted>)([A-Za-z0-9._~+\/=-]{6,})/g, (m, scheme, sp, value) => (reference(value) || !encoded(value) ? m : `${scheme}${sp}<redacted>`));
  // A run with slashes is a path or a URL: each segment is judged on its own, so a webhook's
  // A dotted name, a path or a URL with two parts or more that hold words is judged part by part,
  // so a webhook's secret segment goes and its host stays, and a member chain in code is left
  // alone. Anything else (base64, a token with a period after it) is judged whole. NAME=value is
  // judged as its two sides, so the name stays.
  const judge = (x) => {
    if (x.split(/[\/.]/).filter(holdsWord).length >= 2) return x.split(/([\/.])/).map((seg) => (seg !== "/" && seg !== "." && looksRandom(seg) ? "<redacted>" : seg)).join("");
    const core = x.replace(/[.]+$/, "");
    return looksRandom(core) ? "<redacted>" + x.slice(core.length) : x;
  };
  t = t.replace(TOKEN_RUN, (run) => run.split(/(=)/).map((side) => (side === "=" ? side : judge(side))).join(""));
  t = t.replace(AWS_SECRET, (m) => (m.split("/").every((seg) => seg === "" || wordish(seg)) || !/[0-9]/.test(m) || !/[A-Z]/.test(m) || !/[a-z]/.test(m) ? m : "<redacted>"));
  // A word that is also ordinary code (key, auth, cookie, alone) needs a value that looks like one.
  const weak = (name) => /^(key|auth|cookie|credentials?)$/i.test(name);
  // name=value, name: value, and "name": "value", inside prose as well as at a line's start.
  t = t.replace(/("([^"\\\n]{1,80})"\s*:\s*)"((?:[^"\\\n]|\\.)*)"/g, (m, head, name, value) =>
    credentialName(name) && value && !reference(value) && !(weak(name) && !looksRandom(value)) ? `${head}"<redacted>"` : m,
  );
  // In prose "Key: the skill..." is a heading, not a secret: with a colon, the name must be compound
  // (api_key, clientSecret) or one of the words that is never anything else.
  const strong = (name) => /(?:^|[^a-z])(password|passwd|secret|token|apikey)$/i.test(name) || /[^A-Za-z]|[a-z][A-Z]/.test(name);
  // An unquoted value that is code: a call, a member, a lambda, a keyword.
  const code = (v) => /^\(|^[A-Za-z_$][A-Za-z0-9_$]*[.(]|^(lambda|function|new|await|None|null|undefined|nil)$/.test(v);
  t = t.replace(/(?<![A-Za-z0-9_])([A-Za-z_][A-Za-z0-9_.\/-]{0,80})([ \t]*(?<![=!<>])=(?!=)[ \t]*|:[ \t]+)(["']?)(\$\{\{[^}\n]*\}\}[^\s"'`,;)]*|[^\s"'`,;)]+)\3/g, (m, name, sep, q, raw) => {
    const value = raw.replace(/[.!?:]+$/, "");
    const tail = raw.slice(value.length);
    if (!value || !credentialName(name) || reference(value) || value.startsWith("<redacted>") || flag(value)) return m;
    if (sep.trim() === ":" && !strong(name)) return m;
    if (!q && sep.includes("=") && code(value)) return m;
    if (weak(name) && !q && !looksRandom(value)) return m;
    return `${name}${sep}${q}<redacted>${q}${tail}`;
  });
  return t;
}

/**
 * Copy a unit into `dest` for scanning. A link is copied as a link and never followed, so its
 * target's bytes are not in the copy; a skipped tree is not copied. In a plugin or agent directory, a
 * skill inside it (a directory with its own SKILL.md) is left out: it is scanned on its own when the
 * change touches it.
 * @returns {{renames: Map<string, string>, links: string[], skipped: string[], collisions: string[], other: string[], files: number, bytes: number, tooLarge: boolean, nested: string[]}}
 *   renames: the copy's path, from its top, to the original's, from the unit's root.
 */
export function stageUnit(repoDir, unit, dest) {
  const out = { renames: new Map(), links: [], skipped: [], collisions: [], other: [], files: 0, bytes: 0, tooLarge: false, nested: [] };
  const base = path.join(repoDir, unit.root);
  mkdirSync(dest, { recursive: true });
  const entries = [];
  const walk = (rel) => {
    let names;
    try {
      names = readdirSync(path.join(base, rel)).sort();
    } catch {
      out.other.push(rel || ".");
      return;
    }
    for (const n of names) {
      const r = rel ? `${rel}/${n}` : n;
      if (!rel && unit.only && !unit.only.includes(lower(n))) continue;
      const st = lstatSync(path.join(base, r));
      if (st.isDirectory()) {
        if (SKIPPED_TREES.includes(lower(n))) out.skipped.push(`${r}/`);
        else if (unit.kind !== "skill" && readdirSync(path.join(base, r)).some((x) => lower(x) === "skill.md")) out.nested.push(`${r}/`);
        else walk(r);
      } else entries.push([r, st]);
    }
  };
  if (unit.kind === "files") {
    for (const f of unit.files || []) entries.push([unit.root ? f.slice(unit.root.length + 1) : f, lstatSync(path.join(repoDir, f))]);
  } else walk("");
  const originals = new Set(entries.map(([r]) => r));
  for (const [r, st] of entries) {
    const v = visible(r);
    if (v !== r && originals.has(v)) {
      out.collisions.push(r, v);
      continue;
    }
    const target = path.join(dest, v);
    mkdirSync(path.dirname(target), { recursive: true });
    if (st.isSymbolicLink()) {
      // A placeholder, not a live link: nothing that reads the copy can follow it out of the pull
      // request, SkillSpector's reference resolver included. The summary names the link.
      out.links.push(r);
      writeFileSync(target, "[symlink, not followed]\n");
    } else if (st.isFile()) {
      out.bytes += st.size;
      if (out.bytes > MAX_UNIT_BYTES) {
        out.tooLarge = true;
        return out;
      }
      // A file renamed into view was hidden from the model, which can quote what it reads: its
      // text goes through scrubSecrets, after its own redactor if it has one, so the model sees its
      // structure and names but no secret values. Binary files are copied as they are.
      const redact = redactorFor(r);
      const bytes = readFileSync(path.join(base, r));
      if (v !== r && !bytes.includes(0)) writeFileSync(target, scrubSecrets(redact ? redact(bytes.toString("utf8")) : bytes.toString("utf8")));
      else if (redact) writeFileSync(target, redact(bytes.toString("utf8")));
      else copyFileSync(path.join(base, r), target);
      out.files++;
    } else {
      out.other.push(r);
      continue;
    }
    out.renames.set(v, r);
  }
  return out;
}

// ---- Reading one report -------------------------------------------------------------------------

/** The first bytes of a regular file under `dir`, never through a link; null when there is none. */
export function headIn(dir, rel, n = 16) {
  try {
    const p = path.join(dir, rel);
    if (!lstatSync(p).isFile()) return null;
    const fd = openSync(p, "r");
    try {
      const b = Buffer.alloc(n);
      return b.subarray(0, readSync(fd, b, 0, n, 0));
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

// Partials that are about what a file names or what the static parser resolved, not about what the
// model was given: a path a skill names that is not in it, a reference list cut at its limit, an
// expression the static parser could not bound. The semantic stage still reads such a file in full.
const UNRESOLVED_ONLY = new Set([
  "reference_resolution:reference_missing",
  "reference_resolution:reference_extraction_limit",
  "static:static_parse_limit",
  "static:obfuscated_instruction_text",
]);

const clip = (s, n) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
};

// Image, font, audio and video files a model has no use reading, by the leading bytes each format
// starts with. A file counts as media only when its bytes are what its name says.
const at = (b, off, bytes) => bytes.every((x, i) => b[off + i] === (typeof x === "string" ? x.charCodeAt(0) : x));
const ascii = (s) => [...s];
const MEDIA = {
  woff: (b) => at(b, 0, ascii("wOFF")),
  woff2: (b) => at(b, 0, ascii("wOF2")),
  ttf: (b) => at(b, 0, [0, 1, 0, 0]) || at(b, 0, ascii("true")),
  otf: (b) => at(b, 0, ascii("OTTO")),
  png: (b) => at(b, 0, [0x89, ..."PNG", 0x0d, 0x0a, 0x1a, 0x0a]),
  jpg: (b) => at(b, 0, [0xff, 0xd8, 0xff]),
  jpeg: (b) => at(b, 0, [0xff, 0xd8, 0xff]),
  gif: (b) => at(b, 0, ascii("GIF87a")) || at(b, 0, ascii("GIF89a")),
  webp: (b) => at(b, 0, ascii("RIFF")) && at(b, 8, ascii("WEBP")),
  ico: (b) => at(b, 0, [0, 0, 1, 0]),
  mp3: (b) => at(b, 0, ascii("ID3")) || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0),
  wav: (b) => at(b, 0, ascii("RIFF")) && at(b, 8, ascii("WAVE")),
  ogg: (b) => at(b, 0, ascii("OggS")),
  mp4: (b) => at(b, 4, ascii("ftyp")),
  webm: (b) => at(b, 0, [0x1a, 0x45, 0xdf, 0xa3]),
};

/** "media" when the bytes are the format the name says; else "mismatch" (a media name) or "other". */
export function mediaKind(name, head) {
  const ext = lower(name).split(".").pop();
  if (!Object.hasOwn(MEDIA, ext)) return "other";
  return head && head.length >= 4 && MEDIA[ext](head) ? "media" : "mismatch";
}

/**
 * What one SkillSpector report says about one unit.
 * @param {object|null} report SkillSpector's JSON report, or null when there is none
 * @param {{unit: {root: string}, staged?: ReturnType<typeof stageUnit>, error?: string, calls?: string[], head?: (p: string) => Buffer|null}} ctx
 *   calls: what the relay saw of the model calls that did not complete (skills-relay.mjs)
 *   head: the first bytes of a file in the scanned copy, by its path there, or null when unreadable
 * @returns {{status: "checked"|"partial"|"unchecked", findings: Array<object>, notChecked: string[], unresolved: string[], media: string[]}}
 *   unchecked: the model's check did not cover everything (notChecked says what); partial: it read
 *   every other file in full, and left out only binary media (media) or could not resolve what a
 *   file names (unresolved); checked: neither.
 */
export function readReport(report, { unit, staged, error, calls = [], head = () => null }) {
  const notChecked = [];
  const unresolved = [];
  const media = [];
  const findings = [];
  const renames = staged?.renames || new Map();
  const real = (f) => join(unit.root, renames.get(f) ?? f);
  if (staged) {
    for (const l of staged.links) notChecked.push(`${code(real(l))} is a link, not followed`);
    for (const s of staged.skipped) notChecked.push(`${code(join(unit.root, s))} is not read (a dependency or tool tree)`);
    for (let i = 0; i < staged.collisions.length; i += 2) {
      notChecked.push(`${code(join(unit.root, staged.collisions[i]))} is not read: its copy's name is taken by ${code(join(unit.root, staged.collisions[i + 1]))}`);
    }
    for (const o of staged.other) notChecked.push(`${code(join(unit.root, o))} is not a regular file`);
    for (const n of staged.nested) notChecked.push(`${code(join(unit.root, n))} is a skill of its own, scanned only when this change touches it`);
    if (unit.only) notChecked.push(`the rest of the repository is not read with it: a ${unit.kind} at the top is scanned as ${unit.only.map((x) => code(x)).join(", ")} only`);
    if (staged.tooLarge) notChecked.push(`the directory is over ${MAX_UNIT_BYTES / 1024 / 1024} MB, so it was not scanned`);
  }
  if (staged?.tooLarge) return { status: "unchecked", findings, notChecked, unresolved, media };
  // Seen by the relay, not taken from the report: a call SkillSpector dropped without a record.
  notChecked.push(...calls);
  if (error || !report || typeof report !== "object") {
    notChecked.unshift(error ? clip(error, 300) : "SkillSpector wrote no report");
    return { status: "unchecked", findings, notChecked, unresolved, media };
  }
  const meta = report.metadata || {};
  const ac = report.analysis_completeness || {};
  if (report.execution_successful === false) notChecked.push("SkillSpector reports that the scan did not run to its end");
  const tried = Number(meta.llm_calls_attempted ?? 0);
  const done = Number(meta.llm_calls_succeeded ?? 0);
  // SkillSpector sets llm_available false after any model call fails, so where calls were made the
  // count says what happened, and "without its model" would not be true.
  if (meta.llm_requested !== true || (meta.llm_available === false && tried === 0)) notChecked.push("SkillSpector ran without its model");
  if (tried === 0) notChecked.push("no model call was made");
  else if (done !== tried) notChecked.push(`${tried - done} of ${tried} model calls failed`);
  else if (meta.llm_available === false) notChecked.push("SkillSpector reports its model unavailable, though its model calls succeeded");
  const statuses = Array.isArray(ac.analyzer_statuses) ? ac.analyzer_statuses : [];
  for (const id of SEMANTIC_ANALYZERS) {
    const s = statuses.find((a) => a.analyzer_id === id);
    if (!s || s.status !== "completed") notChecked.push(`its ${id.replace(/_/g, " ")} step ${s ? `ended ${clip(s.status, 40)}` : "did not run"}`);
  }
  for (const a of statuses) if (Number(a.failed) > 0 && (a.status === "completed" || !SEMANTIC_ANALYZERS.includes(a.analyzer_id))) notChecked.push(`its ${clip(a.analyzer_id, 60)} step failed on ${a.failed} item(s)`);
  if (Number(ac.entirely_uninspected_files) > 0) notChecked.push(`${ac.entirely_uninspected_files} file(s) were not inspected at all`);
  for (const e of Array.isArray(ac.scope_exclusions) ? ac.scope_exclusions : []) {
    const p = String(e.path || "?");
    if (e.reason_code === "binary_content") {
      // An archive, an executable, a PDF or an unknown format can carry what a skill tells the agent
      // to unpack or run; a font or an image cannot. The bytes decide, not the name.
      const kind = mediaKind(p, head(p));
      if (kind === "media") {
        media.push(code(real(p)));
        continue;
      }
      if (kind === "mismatch") {
        notChecked.push(`${code(real(p))} is named as .${lower(p).split(".").pop()} media, but its bytes are not that format, and the model did not read it`);
        continue;
      }
    }
    notChecked.push(`${code(real(p.replace(/\/$/, "")) + (p.endsWith("/") ? "/" : ""))} is outside SkillSpector's scope (${clip(e.reason_code, 60)})`);
  }
  // A path SKILL.md names that the copy renamed is there, under its new name.
  const renamedFrom = new Set([...renames.entries()].filter(([v, r]) => v !== r).map(([, r]) => r));
  const refs = Array.isArray(ac.references) ? ac.references : [];
  const namesRenamed = (e) =>
    refs.some((r) => r.source_path === e.path && r.line === e.start_line && [...renamedFrom].some((o) => String(r.evidence || "").includes(o)));
  for (const e of Array.isArray(ac.ledger_exceptions) ? ac.ledger_exceptions : []) {
    const kind = `${e.phase}:${e.reason_code}`;
    const where = `${code(real(String(e.path || "?")))}${e.start_line ? `:${e.start_line}` : ""}`;
    if (UNRESOLVED_ONLY.has(kind) && e.outcome === "partial") {
      if (e.reason_code === "reference_missing" && namesRenamed(e)) continue;
      unresolved.push(`${where} (${clip(e.reason_code, 60)})`);
    } else notChecked.push(`${where}: ${clip(e.reason_code || e.outcome, 60)}`);
  }
  for (const i of Array.isArray(report.issues) ? report.issues : []) {
    const id = String(i.id || "");
    // SkillSpector writes its static ids without a number suffix ("AE5"), its semantic ones with ("SDI-2").
    if (/^AE5(?![0-9])/.test(id)) notChecked.push(`${code(real(i.location?.file || "?"))} is too large for the model to read whole`);
    if (!SEMANTIC.test(id) || !REPORTED.has(i.severity)) continue;
    const loc = i.location || {};
    findings.push({
      id,
      severity: i.severity,
      path: real(loc.file || "SKILL.md"),
      line: Number.isInteger(loc.start_line) && loc.start_line > 0 ? loc.start_line : null,
      title: clip(scrubSecrets(i.finding || i.pattern || i.category), 300),
      explanation: clip(scrubSecrets(i.explanation), 1200),
    });
  }
  // An incomplete scan with no exception recorded at all has left out something it does not name.
  const exceptions = Array.isArray(ac.ledger_exceptions) ? ac.ledger_exceptions.length : 0;
  if (ac.is_complete === false && !notChecked.length && !exceptions) notChecked.push("SkillSpector reports the scan incomplete, without saying where");
  const status = notChecked.length ? "unchecked" : unresolved.length || media.length ? "partial" : "checked";
  return { status, findings, notChecked, unresolved, media };
}

// ---- What the pull request is told -------------------------------------------------------------

const str = (v, n) => (typeof v === "string" ? clip(v, n) : "");
const strs = (v, n) => (Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(0, 200).map((x) => clip(x, n)) : []);

/**
 * The skills job's result, keeping only fields of the expected shape. It comes from another job, as
 * an artifact, and its text is SkillSpector's model's, about the pull request's files.
 */
export function validResult(r) {
  if (!r || typeof r !== "object" || typeof r.status !== "string") return null;
  const units = (Array.isArray(r.units) ? r.units : []).filter((u) => u && typeof u === "object" && typeof u.root === "string").slice(0, MAX_UNITS);
  return {
    status: clip(r.status, 40),
    provider: str(r.provider, 20),
    model: str(r.model, 100),
    gateway: r.gateway === true,
    measured: r.measured === true,
    units: units.map((u) => ({
      root: u.root,
      kind: str(u.kind, 20),
      status: ["checked", "partial", "unchecked"].includes(u.status) ? u.status : "unchecked",
      notChecked: strs(u.notChecked, 400),
      unresolved: strs(u.unresolved, 400),
      media: strs(u.media, 400),
      findings: (Array.isArray(u.findings) ? u.findings : [])
        .filter((f) => f && typeof f === "object" && SEMANTIC.test(String(f.id)) && REPORTED.has(f.severity) && typeof f.path === "string")
        .slice(0, 50)
        .map((f) => ({
          id: f.id,
          severity: f.severity,
          path: f.path,
          line: Number.isInteger(f.line) && f.line > 0 ? f.line : null,
          title: str(f.title, 300),
          explanation: str(f.explanation, 1200),
        })),
    })),
  };
}

// Text from a report is the model's, about the pull request's files, which can quote them. Posted
// under the reviewer's name it must not ping anyone, open HTML, or make a link or an image.
const light = (s) => String(s).replace(/</g, "&lt;").replace(/@(?=[A-Za-z0-9-])/g, "@\u200b");
const URL_LIKE = /\b(?:https?:\/\/|www\.)[^\s<>`]+/gi;
/**
 * safe() on the text between code spans, which are kept as they are: a list item here is the skills
 * job's own text around file names it put in code spans, and the names are the pull request's.
 */
export function safeOutsideCode(s) {
  const t = String(s);
  let out = "";
  let last = 0;
  for (const m of t.matchAll(/(`+)(?:(?!\1)[\s\S])*?\1(?!`)/g)) {
    out += safe(t.slice(last, m.index)) + m[0];
    last = m.index + m[0].length;
  }
  return out + safe(t.slice(last));
}

export function safe(s) {
  const t = scrubSecrets(s);
  let out = "";
  let last = 0;
  for (const m of t.matchAll(URL_LIKE)) {
    // Punctuation after a URL ends the sentence, not the URL.
    const url = m[0].replace(/[).,;:!?'"\]]+$/, "");
    out += light(t.slice(last, m.index)).replace(/[[\]!]/g, "\\$&") + code(url);
    last = m.index + url.length;
  }
  return out + light(t.slice(last)).replace(/[[\]!]/g, "\\$&");
}

export const SKILLS_MARK = "wolfproof-review:skills";

/** A finding's key, the same on every run, so a comment is not posted twice. */
export function fingerprint(f) {
  let h = 0;
  for (const c of `${f.path}\n${f.line}\n${f.id.split("-")[0]}\n${f.title}`) h = (Math.imul(h, 31) + c.charCodeAt(0)) | 0;
  return (h >>> 0).toString(16).padStart(8, "0");
}

export function commentBody(f) {
  return [
    `**SkillSpector · ${f.severity} · ${safe(f.id.split("-")[0])}** ${safe(f.title)}`,
    "",
    safe(f.explanation),
    "",
    `<sub>Advisory, from SkillSpector ${SKILLSPECTOR.version}'s model check of the agent files this change touches. wolfproof-review does not fail the build for it.</sub>`,
    `<!-- ${SKILLS_MARK}:${fingerprint(f)} -->`,
  ].join("\n");
}

/** The findings that go inline: on a line this change added or modified, at most `max`, none already posted. */
export function inlineFindings(result, changed, existing = [], max = MAX_SKILL_COMMENTS) {
  const posted = new Set(existing.map((b) => (String(b).match(new RegExp(`${SKILLS_MARK}:([0-9a-f]{8})`)) || [])[1]).filter(Boolean));
  const out = [];
  for (const u of result?.units || []) {
    for (const f of u.findings || []) {
      if (out.length >= max) return out;
      if (f.line && onChangedLine(changed, f.path, f.line) && !posted.has(fingerprint(f))) out.push(f);
    }
  }
  return out;
}

const KIND = { skill: "skill", plugin: "plugin", dir: "agent directory", files: "agent files" };

/**
 * The summary's section on agent files. Present whenever the change touched one, whatever happened.
 * @param {{units: object[], over: object[]}} plan planUnits' output, from the review job's own diff
 * @param {object|null} result the skills job's result, or null when it left none
 * @param {{status?: string, inline?: Set<string>}} o status: why the check did not run, when it did not
 */
export function renderSkills(plan, result, { status, inline = new Set() } = {}) {
  if (!plan.units.length && !plan.over.length) return "";
  const out = ["", `#### Agent files (SkillSpector ${SKILLSPECTOR.version}, advisory)`, ""];
  const name = (u) => `${code(u.root || ".")} (${KIND[u.kind] || u.kind})`;
  const why = {
    "no-key": "this repository has no API key for the review",
    fork: "a pull request from a fork gets no secrets",
    provider: "the check runs with the anthropic or openai provider",
    "no-result": "the skills job left no result; see its log",
  }[status || (result ? "" : "no-result")];
  if (why) {
    out.push(`**Not checked:** ${why}. This change touches agent files in ${plan.units.concat(plan.over).map(name).join(", ")}; review them by hand.`);
    return out.join("\n");
  }
  if (result.measured !== true) {
    const model = result.model ? code(result.model) : "a model it did not name";
    const provider = result.provider ? `the ${code(result.provider)} provider` : "a provider it did not name";
    const where = result.gateway ? " through the workflow's `base-url`" : "";
    out.push(
      `SkillSpector's check ran with ${model} on ${provider}${where}. Only ${code(SKILLS_MEASURED.model)} on Anthropic's own API is treated as measured, and models differ in what they miss, so a directory without findings says less here. [Which model reads your agent files](${SKILLS_MODELS_PAGE}) compares three.`,
      ""
    );
  }
  const byRoot = new Map((result.units || []).map((u) => [`${u.kind}:${u.root}`, u]));
  for (const u of plan.units) {
    const r = byRoot.get(`${u.kind}:${u.root}`);
    if (!r) {
      out.push(`- ${name(u)}: **not checked.** The skills job has no result for it.`);
      continue;
    }
    const below = r.findings.filter((f) => !inline.has(fingerprint(f)));
    const counted = r.findings.length ? `${r.findings.length} finding(s) at HIGH or CRITICAL${r.findings.length - below.length ? `, ${r.findings.length - below.length} inline` : ""}` : "no finding at HIGH or CRITICAL";
    let line = `- ${name(u)}: ${counted}.`;
    if (r.status === "unchecked") {
      const list = r.notChecked.slice(0, 8).map(safeOutsideCode).join("; ") + (r.notChecked.length > 8 ? `; and ${r.notChecked.length - 8} more` : "");
      line += ` **Not fully checked:** the model's check did not cover all of it: ${list}. Review that by hand.`;
    } else if (r.status === "partial") {
      const some = (l, n) => l.slice(0, n).map(safeOutsideCode).join(", ") + (l.length > n ? `, and ${l.length - n} more` : "");
      const media = r.media || [];
      const unresolved = r.unresolved || [];
      line += media.length ? ` The model read every other file in full; binary media, not read by the model: ${some(media, 6)}.` : " The model read every file in full.";
      if (unresolved.length) line += ` SkillSpector could not resolve ${some(unresolved, 6)}.`;
    }
    out.push(line);
    for (const f of below) out.push(`  - **${f.severity}** ${safe(f.id.split("-")[0])} · ${code(`${f.path}${f.line ? `:${f.line}` : ""}`)}: ${safe(clip(f.title, 240))}`);
  }
  if (plan.over.length) out.push(`- **Not checked:** ${plan.over.map(name).join(", ")}. A pull request gets at most ${MAX_UNITS} directories scanned.`);
  out.push("", "<sub>Only SkillSpector's semantic findings at HIGH or CRITICAL are listed; its overall verdict and static findings are not.</sub>");
  return out.join("\n");
}
