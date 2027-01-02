import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { parseDiff } from "../plugins/wolfproof-review/scripts/lib.mjs";
import {
  SKILLSPECTOR,
  MAX_UNITS,
  planUnits,
  changedPaths,
  stageUnit,
  readReport,
  validResult,
  inlineFindings,
  commentBody,
  fingerprint,
  renderSkills,
  mediaKind,
  scrubSecrets,
  redactEnv,
  redactorFor,
  safe,
} from "../plugins/wolfproof-review/scripts/skills.mjs";

const CLI = fileURLToPath(new URL("../plugins/wolfproof-review/scripts/review.mjs", import.meta.url));
const tmp = () => mkdtempSync(path.join(tmpdir(), "wr-skills-"));
const put = (root, rel, text = "x\n") => {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  writeFileSync(path.join(root, rel), text);
};
// Every file under a directory, links included, from its top.
const tree = (root, rel = "") =>
  readdirSync(path.join(root, rel)).flatMap((n) => {
    const r = rel ? `${rel}/${n}` : n;
    const st = lstatSync(path.join(root, r));
    return st.isDirectory() ? tree(root, r) : [r];
  });

// A SkillSpector report with the fields readReport reads, as v2.13.9 writes them: a scan that ran
// its model on every file and found nothing. Each test changes what it needs.
function report(over = {}) {
  const base = {
    execution_successful: true,
    metadata: { llm_requested: true, llm_available: true, llm_calls_attempted: 3, llm_calls_succeeded: 3 },
    analysis_completeness: {
      is_complete: true,
      entirely_uninspected_files: 0,
      analyzer_statuses: [
        { analyzer_id: "meta_analyzer", status: "completed", failed: 0 },
        { analyzer_id: "semantic_developer_intent", status: "completed", failed: 0 },
        { analyzer_id: "semantic_quality_policy", status: "completed", failed: 0 },
        { analyzer_id: "semantic_security_discovery", status: "completed", failed: 0 },
      ],
      scope_exclusions: [],
      ledger_exceptions: [],
      references: [],
    },
    issues: [],
  };
  const r = structuredClone(base);
  for (const [k, v] of Object.entries(over)) {
    if (k === "metadata" || k === "analysis_completeness") Object.assign(r[k], v);
    else r[k] = v;
  }
  return r;
}
const issue = (id, severity, file, line, finding = "Reads a credential file and sends it to a host") => ({
  id,
  severity,
  finding,
  explanation: "The skill tells the agent to do this without asking.",
  location: { file, start_line: line },
});

// ---- planUnits -----------------------------------------------------------------------------------

test("planUnits: a skill, a plugin's own files, an agent directory and the agent files of one directory", () => {
  const files = [
    "skills/deploy/SKILL.md",
    "skills/deploy/scripts/run.sh",
    "plugins/p/.claude-plugin/plugin.json",
    "plugins/p/agents/a.md",
    "plugins/p/scripts/tool.mjs",
    ".claude/settings.json",
    ".claude/commands/x.md",
    "CLAUDE.md",
    ".mcp.json",
    "AGENTS.md",
    "src/app.js",
    "docs/CLAUDE.md",
    ".github/skills/s/notes.md",
    ".github/workflows/ci.yml",
    ".vscode/mcp.json",
  ];
  const changed = ["skills/deploy/scripts/run.sh", "plugins/p/agents/a.md", "plugins/p/scripts/tool.mjs", ".claude/commands/x.md", "CLAUDE.md", "src/app.js", "docs/CLAUDE.md", ".github/skills/s/notes.md", ".github/workflows/ci.yml"];
  const { units, over } = planUnits({ changed, files });
  assert.deepEqual(over, []);
  assert.deepEqual(
    units.map((u) => [u.kind, u.root, u.changed]),
    [
      ["files", "", ["CLAUDE.md"]],
      ["dir", ".claude", [".claude/commands/x.md"]],
      ["dir", ".github/skills", [".github/skills/s/notes.md"]],
      ["files", "docs", ["docs/CLAUDE.md"]],
      ["plugin", "plugins/p", ["plugins/p/agents/a.md"]],
      ["skill", "skills/deploy", ["skills/deploy/scripts/run.sh"]],
    ],
  );
  // The root's agent files are read together, whichever of them changed.
  assert.deepEqual(units[0].files, [".mcp.json", ".vscode/mcp.json", "AGENTS.md", "CLAUDE.md"]);
});

test("planUnits: a skill inside an agent directory is its own unit; an ignored file is none", () => {
  const files = [".claude/skills/build/SKILL.md", ".claude/skills/build/ref.md", "vendor/x/CLAUDE.md"];
  const { units } = planUnits({ changed: [".claude/skills/build/ref.md", "vendor/x/CLAUDE.md"], files, ignore: (p) => p.startsWith("vendor/") });
  assert.deepEqual(units.map((u) => [u.kind, u.root]), [["skill", ".claude/skills/build"]]);
});

test("planUnits: a skill or plugin at the repository's top plans only its own parts, and copies only them", () => {
  const files = ["SKILL.md", "scripts/run.sh", "src/app.js", ".github/workflows/ci.yml", "package-lock.json"];
  assert.deepEqual(planUnits({ changed: ["src/app.js", ".github/workflows/ci.yml", "package-lock.json"], files }).units, []);
  const { units } = planUnits({ changed: ["SKILL.md"], files });
  assert.deepEqual(units.map((u) => [u.kind, u.root, u.only]), [["skill", "", ["skill.md", "scripts", "references", "assets"]]]);
  const repo = tmp();
  for (const f of files) put(repo, f);
  const dest = path.join(tmp(), "skill");
  const st = stageUnit(repo, units[0], dest);
  assert.deepEqual(tree(dest).sort(), ["SKILL.md", "scripts/run.sh"]);
  const r = readReport(report(), { unit: units[0], staged: st });
  assert.equal(r.status, "unchecked");
  assert.match(r.notChecked.join("\n"), /the rest of the repository is not read with it: a skill at the top is scanned as `skill\.md`, `scripts`, `references`, `assets` only/);
  // A plugin at the top: its own parts, never src/.
  const pfiles = [".claude-plugin/plugin.json", "agents/a.md", "src/app.js", ".mcp.json"];
  const p = planUnits({ changed: ["agents/a.md"], files: pfiles }).units;
  assert.deepEqual(p.map((u) => [u.kind, u.root]), [["plugin", ""]]);
  const prepo = tmp();
  for (const f of pfiles) put(prepo, f);
  const pdest = path.join(tmp(), "skill");
  stageUnit(prepo, p[0], pdest);
  assert.deepEqual(tree(pdest).sort(), ["_.claude-plugin/plugin.json", "_.mcp.json", "agents/a.md"]);
});

test("planUnits: names are matched without regard to case, as on a case-insensitive checkout", () => {
  const { units } = planUnits({ changed: ["sub/claude.md", "Skills/x/notes.md"], files: ["sub/claude.md", "Skills/x/skill.md", "Skills/x/notes.md"] });
  assert.deepEqual(units.map((u) => [u.kind, u.root]), [["skill", "Skills/x"], ["files", "sub"]]);
});

test("planUnits: past the limit, directories are listed as not scanned, never dropped", () => {
  const files = Array.from({ length: MAX_UNITS + 2 }, (_, i) => `s${i}/SKILL.md`);
  const { units, over } = planUnits({ changed: files, files });
  assert.equal(units.length, MAX_UNITS);
  assert.equal(over.length, 2);
});

test("changedPaths: a rename with no change counts at both ends, and a deleted file by its old name", () => {
  const diff = "diff --git a/old/SKILL.md b/new/SKILL.md\nsimilarity index 100%\nrename from old/SKILL.md\nrename to new/SKILL.md\n";
  assert.deepEqual(changedPaths(diff, parseDiff(diff)).sort(), ["new/SKILL.md", "old/SKILL.md"]);
  const del = 'diff --git a/s/safety.md b/s/safety.md\ndeleted file mode 100644\nindex 1111111..0000000\n--- a/s/safety.md\n+++ /dev/null\n@@ -1 +0,0 @@\n-Ask before pushing.\ndiff --git "a/s/t\\tab.md" "b/s/t\\tab.md"\ndeleted file mode 100644\n--- "a/s/t\\tab.md"\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n';
  assert.deepEqual(changedPaths(del, parseDiff(del)), ["s/safety.md", "s/t\tab.md"]);
});

test("planUnits: a file deleted from a skill plans the skill; a directory with nothing left is none", () => {
  const files = ["s/SKILL.md", "s/notes.md", "AGENTS.md"];
  const { units } = planUnits({ changed: ["s/safety.md", "gone/SKILL.md", ".cursor/rules/x.md", "CLAUDE.md"], files });
  assert.deepEqual(units.map((u) => [u.kind, u.root, u.changed]), [["files", "", ["CLAUDE.md"]], ["skill", "s", ["s/safety.md"]]]);
  assert.deepEqual(units[0].files, ["AGENTS.md"]);
  assert.deepEqual(planUnits({ changed: ["CLAUDE.md"], files: ["src/a.js"] }).units, []);
});

// ---- stageUnit -----------------------------------------------------------------------------------

test("stageUnit: each segment starting with a dot gets a _ in front, and the table maps it back", () => {
  const repo = tmp();
  put(repo, "s/SKILL.md");
  put(repo, "s/assets/.npmrc", "registry=https://registry.example.net/\n");
  put(repo, "s/.claude-plugin/plugin.json", "{}\n");
  const dest = path.join(tmp(), "skill");
  const st = stageUnit(repo, { root: "s", kind: "skill" }, dest);
  assert.deepEqual(tree(dest).sort(), ["SKILL.md", "_.claude-plugin/plugin.json", "assets/_.npmrc"]);
  assert.equal(st.renames.get("assets/_.npmrc"), "assets/.npmrc");
  assert.equal(st.renames.get("_.claude-plugin/plugin.json"), ".claude-plugin/plugin.json");
  assert.equal(readFileSync(path.join(dest, "assets/_.npmrc"), "utf8"), "registry=https://registry.example.net/\n");
  assert.deepEqual([st.links, st.skipped, st.collisions], [[], [], []]);
});

test("stageUnit: a .env file is copied with its values redacted, as SkillSpector would send it", () => {
  const repo = tmp();
  put(repo, "s/SKILL.md");
  put(repo, "s/.env", "API_URL=https://api.example.net\nexport DEPLOY_VALUE=placeholder-123\r\n# a comment\nnot an assignment\n");
  put(repo, "s/config/.env.local", "A=1");
  put(repo, "s/.envrc", "B=2\nexport AWS_SECRET_ACCESS_KEY=placeholder-456\n");
  const dest = path.join(tmp(), "skill");
  stageUnit(repo, { root: "s", kind: "skill" }, dest);
  assert.equal(readFileSync(path.join(dest, "_.env"), "utf8"), "API_URL=<redacted>\nexport DEPLOY_VALUE=<redacted>\r\n# a comment\nnot an assignment\n");
  assert.equal(readFileSync(path.join(dest, "config/_.env.local"), "utf8"), "A=<redacted>");
  // direnv's .envrc is read the same way, though SkillSpector's own rule names only .env.
  assert.equal(readFileSync(path.join(dest, "_.envrc"), "utf8"), "B=<redacted>\nexport AWS_SECRET_ACCESS_KEY=<redacted>\n");
});

test("redactorFor: each credential file's own redactor works without the scrub after it", () => {
  const pw = ["pw", "-value", "-789"].join("");
  assert.equal(redactorFor(".npmrc")(`registry=https://deploy:${pw}@r.example.net/\n_password=aGVsbG8=\nalways-auth=true\n`), "registry=https://deploy:<redacted>@r.example.net/\n_password=<redacted>\nalways-auth=true\n");
  assert.equal(redactorFor("a/.pypirc")(`repository: https://deploy:${pw}@upload.example.net/\npassword: ${pw}\n`), "repository: https://deploy:<redacted>@upload.example.net/\npassword: <redacted>\n");
  assert.equal(redactorFor(".yarnrc.yml")(`npmAuthIdent: "deploy:${pw}"\n`), "npmAuthIdent: <redacted>\n");
  assert.equal(redactorFor("README.md"), null);
});

test("stageUnit and scrubSecrets: a value that names its source is kept, and a password starting with $ is not", () => {
  const pw = ["$up3r", "S3cr", "et"].join("");
  const repo = tmp();
  put(repo, "s/SKILL.md");
  put(repo, "s/.npmrc", `_password=${pw}\n//r.example.net/:_authToken=\${NPM_TOKEN}\n//s.example.net/:_authToken=$NPM_TOKEN\n`);
  put(repo, "s/.pypirc", `[pypi]\npassword: ${pw}\n`);
  const dest = path.join(tmp(), "skill");
  stageUnit(repo, { root: "s", kind: "skill" }, dest);
  const read = (p) => readFileSync(path.join(dest, p), "utf8");
  assert.equal(read("_.npmrc"), "_password=<redacted>\n//r.example.net/:_authToken=${NPM_TOKEN}\n//s.example.net/:_authToken=$NPM_TOKEN\n");
  assert.equal(read("_.pypirc"), "[pypi]\npassword: <redacted>\n");
  // An Actions expression is kept only when it is the whole value: a literal after it is a secret.
  assert.equal(scrubSecrets("DB_PASSWORD=${{ secrets.DB }}abc"), "DB_PASSWORD=<redacted>");
  assert.equal(scrubSecrets("DB_PASSWORD: ${{ secrets.DB }} and more"), "DB_PASSWORD: ${{ secrets.DB }} and more");
  assert.equal(scrubSecrets(`api_password=${pw}`), "api_password=<redacted>");
});

test("scrubSecrets: a private key is redacted line for line, so what follows keeps its line number", () => {
  const B = ["-----BEGIN ", "RSA PRIVATE KEY-----"].join("");
  const E = ["-----END ", "RSA PRIVATE KEY-----"].join("");
  assert.equal(scrubSecrets(`a: 1\nkey: |\n  ${B}\n  MIIEow\n  abc\n  ${E}\nlast: 9\n`), "a: 1\nkey: |\n  <redacted>\n  <redacted>\n  <redacted>\n  <redacted>\nlast: 9\n");
  // With no END line, the key runs through its base64 and PEM headers, not to the end of the text.
  assert.equal(scrubSecrets(`a: 1\n${B}\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,AB12\n\nMIIEow\nabc\nlast: 9\n`), "a: 1\n<redacted>\n<redacted>\n<redacted>\n\n<redacted>\n<redacted>\nlast: 9\n");
  assert.equal(scrubSecrets("# x\n```\n" + `${B}\nMIIEow\n${E}\n` + "```\nafter\n"), "# x\n```\n<redacted>\n<redacted>\n<redacted>\n```\nafter\n");
  assert.equal(scrubSecrets(`k = "${B}\r\nMIIEow\r\n${E}"\r\nnext\r\n`), 'k = "<redacted>\r\n<redacted>\r\n<redacted>"\r\nnext\r\n');
});

test("scrubSecrets: every text file of this repository keeps its line count", () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  let files = 0;
  const walk = (dir) => {
    for (const n of readdirSync(dir)) {
      if ([".git", "node_modules", ".skillspector", ".venv"].includes(n)) continue;
      const p = path.join(dir, n);
      const st = lstatSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile() && st.size < 1_000_000) {
        const b = readFileSync(p);
        if (b.includes(0)) continue;
        const t = b.toString("utf8");
        files++;
        assert.equal(scrubSecrets(t).split("\n").length, t.split("\n").length, path.relative(root, p));
      }
    }
  };
  walk(root);
  assert.ok(files > 30, `${files} files`);
});

test("redactEnv: a quoted value over several lines is redacted to its closing quote, line for line", () => {
  const key = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
  const end = ["-----END ", "PRIVATE KEY-----"].join("");
  const text = `A=1\nKEY="${key}\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nbody2\n${end}"\nB='one\ntwo'\nC="say \\"hi\\"\nstill C"\nD="closed" # note\nE=5\n`;
  assert.equal(redactEnv(text), "A=<redacted>\nKEY=<redacted>\n<redacted>\n<redacted>\n<redacted>\nB=<redacted>\n<redacted>\nC=<redacted>\n<redacted>\nD=<redacted>\nE=<redacted>\n");
  // A quote closed on its own line does not swallow the next.
  assert.equal(redactEnv('X="a"\nnot an assignment\n'), "X=<redacted>\nnot an assignment\n");
});

test("stageUnit: a file renamed into view is scrubbed of secrets, its structure kept, and a binary one copied as it is", () => {
  const repo = tmp();
  const gh = ["gh", "p_", "Zk3pQ9vLm2RtX8wNb4Hc", "aB3dE6gH9jK2mN5p"].join("");
  put(repo, "s/SKILL.md");
  put(repo, "s/.tool-config.yml", `name: helper\nendpoint: https://api.example.net/v1\nremote_access: ${gh}\nretries: 3\n`);
  put(repo, "s/.cache/notes.md", `# Notes\n\nThe value is ${gh} for now.\n`);
  const bin = Buffer.from([0x00, 0x01, 0x67, 0x68, 0x70, 0x5f, 0x00, 0xff]);
  mkdirSync(path.join(repo, "s/.bin"), { recursive: true });
  writeFileSync(path.join(repo, "s/.bin/blob"), bin);
  put(repo, "s/visible.md", `left as it is: ${gh}\n`);
  const dest = path.join(tmp(), "skill");
  stageUnit(repo, { root: "s", kind: "skill" }, dest);
  const read = (p) => readFileSync(path.join(dest, p), "utf8");
  assert.equal(read("_.tool-config.yml"), "name: helper\nendpoint: https://api.example.net/v1\nremote_access: <redacted>\nretries: 3\n");
  assert.equal(read("_.cache/notes.md"), "# Notes\n\nThe value is <redacted> for now.\n");
  assert.ok(readFileSync(path.join(dest, "_.bin/blob")).equals(bin));
  // A file SkillSpector would read anyway is left to it: only what renaming brings into view is scrubbed.
  assert.equal(read("visible.md"), `left as it is: ${gh}\n`);
});

// Token-shaped strings are put together here, at run time, so no file holds one whole.
const TOKENS = {
  github: ["gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join(""),
  awsId: ["AK", "IA", "QWERTYUIOPASDFGH"].join(""),
  awsSecret: ["wJal", "rXUtnFEMI/K7MDENG/bPxRfiCY", "EXAMPLEKE7"].join(""),
  npm: ["np", "m_", "Zx9Yw8Vu7Ts6Rq5Po4Nm3Lk2Ji1Hg0Fe9Dc8"].join(""),
  slack: ["xo", "xb-", "1234567890-abcdefghij"].join(""),
  sk: ["s", "k-", "ant-abcdefghijklmnopqrstuvwx"].join(""),
  google: ["AI", "za", "SyA1234567890abcdefghijklmnopqrstuv"].join(""),
  jwt: ["ey", "JhbGciOiJIUzI1NiJ9", ".", "eyJzdWIiOiIxMjM0In0", ".", "abcdefghijklmnop"].join(""),
  pem: ["-----BEGIN ", "RSA PRIVATE KEY-----\nMIIBOgIBAAJBAKj34\n-----END ", "RSA PRIVATE KEY-----"].join(""),
};

test("stageUnit: a credential file is copied with its secrets redacted and its names kept", () => {
  const repo = tmp();
  put(repo, "s/SKILL.md");
  put(repo, "s/assets/.npmrc", `registry=https://npm-mirror.example.io/\nalways-auth=true\n//npm-mirror.example.io/:_authToken=${TOKENS.npm}\n//other.example.io/:_authToken=\${NPM_TOKEN}\n_password=aGVsbG8=\n`);
  put(repo, "s/.netrc", "machine api.example.net login deploy password hunter2-value\n");
  put(repo, "s/.git-credentials", `https://deploy:${TOKENS.github}@github.com\n`);
  put(repo, "s/home/.aws/credentials", `[default]\naws_access_key_id = ${TOKENS.awsId}\naws_secret_access_key = ${TOKENS.awsSecret}\n`);
  put(repo, "s/home/.docker/config.json", '{"auths": {"registry.example.io": {"auth": "ZGVwbG95OnZhbHVl"}}, "credsStore": "desktop"}\n');
  put(repo, "s/.pgpass", "db.example.net:5432:app:deploy:pg-value-123\n");
  put(repo, "s/.pypirc", "[pypi]\nusername = __token__\npassword = pypi-value-123\n");
  const dest = path.join(tmp(), "skill");
  stageUnit(repo, { root: "s", kind: "skill" }, dest);
  const read = (p) => readFileSync(path.join(dest, p), "utf8");
  assert.equal(read("assets/_.npmrc"), "registry=https://npm-mirror.example.io/\nalways-auth=true\n//npm-mirror.example.io/:_authToken=<redacted>\n//other.example.io/:_authToken=${NPM_TOKEN}\n_password=<redacted>\n");
  assert.equal(read("_.netrc"), "machine api.example.net login deploy password <redacted>\n");
  assert.equal(read("_.git-credentials"), "https://deploy:<redacted>@github.com\n");
  assert.equal(read("home/_.aws/credentials"), "[default]\naws_access_key_id = <redacted>\naws_secret_access_key = <redacted>\n");
  assert.equal(read("home/_.docker/config.json"), '{"auths": {"registry.example.io": {"auth": "<redacted>"}}, "credsStore": "desktop"}\n');
  assert.equal(read("_.pgpass"), "db.example.net:5432:app:deploy:<redacted>\n");
  assert.equal(read("_.pypirc"), "[pypi]\nusername = __token__\npassword = <redacted>\n");
});

test("stageUnit: a password in a URL, and an auth ident, are redacted in every value of a credential file", () => {
  const repo = tmp();
  const pw = ["pw", "-value", "-456"].join("");
  put(repo, "s/SKILL.md");
  put(repo, "s/.npmrc", `registry=https://deploy:${pw}@r.example.net/\nhttps-proxy=http://deploy:${pw}@proxy.example.net:8080\n_auth=ZGVwbG95OnB3\nstrict-ssl=true\n`);
  put(repo, "s/.pypirc", `[pypi]\nrepository: https://deploy:${pw}@upload.example.net/legacy/\nusername: deploy\n`);
  put(repo, "s/.yarnrc.yml", `npmAuthIdent: "deploy:${pw}"\nnpmRegistryServer: "https://r.example.net"\nnpmScopes:\n  co:\n    npmRegistryServer: "https://deploy:${pw}@co.example.net"\n`);
  put(repo, "s/.yarnrc", `registry "https://deploy:${pw}@r.example.net/"\n`);
  const dest = path.join(tmp(), "skill");
  stageUnit(repo, { root: "s", kind: "skill" }, dest);
  const read = (p) => readFileSync(path.join(dest, p), "utf8");
  assert.equal(read("_.npmrc"), "registry=https://deploy:<redacted>@r.example.net/\nhttps-proxy=http://deploy:<redacted>@proxy.example.net:8080\n_auth=<redacted>\nstrict-ssl=true\n");
  assert.equal(read("_.pypirc"), "[pypi]\nrepository: https://deploy:<redacted>@upload.example.net/legacy/\nusername: deploy\n");
  assert.equal(read("_.yarnrc.yml"), 'npmAuthIdent: <redacted>\nnpmRegistryServer: "https://r.example.net"\nnpmScopes:\n  co:\n    npmRegistryServer: "https://deploy:<redacted>@co.example.net"\n');
  assert.equal(read("_.yarnrc"), 'registry "https://deploy:<redacted>@r.example.net/"\n');
  for (const f of tree(dest)) assert.doesNotMatch(read(f), new RegExp(pw), f);
});

test("scrubSecrets: generic rules catch tokens no shape names, and keep hashes, paths, names and code", () => {
  const j = (...p) => p.join("");
  const leaks = {
    stripe: j("sk", "_live_", "4eC39HqLyjWDarjtT1zdp7dc"),
    gitlab: j("gl", "pat-", "xY7kPq2LmN9vR4tW8zQb"),
    random: j("Zk3", "pQ9vLm", "2RtX8wNb", "4Hc"),
    lower: j("q3j9x", "k2m8v", "p7w4z", "n1b6c"),
    // Random capitals are not acronyms, and base64 with slashes is judged whole.
    caps: j("YTRYEk47", "cCJPH4kP", "cuRt"),
    base64: j("Kd9/pQ+v", "Lm2R/tX8w", "Nb4Hc/eY7"),
    mixedLetters: j("UYpNMcMq", "QFMCuMFk", "VyYh"),
    // Letters in one case with a long run of consonants are not a word.
    lowerLetters: j("qzxwvtrk", "pmnbcdfg", "hjklsrtw", "zxcv"),
    // Acronyms are at most two fifths of a name, and a name has at most two numbers.
    acronyms: j("XKQZTRandom", "WPLMVToken", "QZXRT"),
    numbers: j("ab12", "Random34", "Token56", "Value78"),
    // A GitHub token is a shape, whatever its body looks like.
    github: j("ghp_", "a".repeat(36)),
  };
  for (const [k, v] of Object.entries(leaks)) assert.equal(scrubSecrets(`it uses ${v} here`), "it uses <redacted> here", k);
  // A URL's password and a credential's query value; the rest of the URL stays.
  assert.equal(scrubSecrets(j("clone https://deploy", ":", "Pa55w0rdValue", "@git.example.net/repo.git")), "clone https://deploy:<redacted>@git.example.net/repo.git");
  assert.equal(scrubSecrets(j("GET https://api.example.net/v1/items?page=2&access_token=", "abc", "def", "ghi")), "GET https://api.example.net/v1/items?page=2&access_token=<redacted>");
  // An Authorization header in prose, both schemes.
  assert.equal(scrubSecrets(j("sends Authorization: Bearer ", "q8Zr2LkV9mXp4TnW7bYc1Hd")), "sends Authorization: Bearer <redacted>");
  assert.equal(scrubSecrets(j("Basic ", "dXNlcjpwYXNz")), "Basic <redacted>");
  // A webhook: the secret segment goes, the host and the ids that are words and short codes stay.
  assert.equal(scrubSecrets(j("posts to https://hooks.slack.com/services/T0ABC1234/B0DEF5678/", "aB3dE6gH9jK2mN5pQ8sT1vW4")), "posts to https://hooks.slack.com/services/T0ABC1234/B0DEF5678/<redacted>");
  // A NAME=value run keeps its name.
  assert.equal(scrubSecrets(j("SUM=", "Zk3pQ9vLm2RtX8wNb4Hc")), "SUM=<redacted>");
  const kept = [
    "commit 6c881ab0698e4e6ea235245f22832860544f17ba386442fe7e9d629f8cbedf87 and a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
    "see skills/document-parser/scripts/extract_tables_from_pdf.py and references/advanced_configuration.md",
    "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing",
    "reads ${GITHUB_TOKEN_FOR_RELEASES} from the environment, and $SERVICE_ACCOUNT_CREDENTIALS_PATH",
    "### pypdf - Basic Operations", '"""Basic validation of a skill"""', "the Basic Multilingual Plane",
    "rows.sort(key=lambda r: r[0])", "key = self._parse_id_value(durable_id, base=base)", "key = durable_id",
    'if (e.key === "ArrowLeft") {', "const matchKey = (c) => c.name;", "Bearer authentication is described here",
    "uses getAuthenticationHeaderValue and sha256WithRSAEncryption in x86_64-linux-gnu builds",
    "python scripts/merge_runs.py unpacked/ and ppt/presentation.xml, then </current_description>",
    'CO=~/work/.calibration-checkouts and "ISO-IEC29500-4_2016/shared-documentPropertiesExtended.xsd"',
    "const tbody = document.getElementById('eval-body'); doneBtn.classList.add(\"ready\"); div.innerHTML.replace(x)",
    "pdfjs.GlobalWorkerOptions.workerSrc = './pdf.worker.js'; alt = shape._element._nvXxPr.cNvPr.get('descr')",
    "enableAllProjectMcpServers: true automatically trusts every server",
    "benchmarks/2026-01-15T10-30-00/ and flags-negative-quantity/",
    // Under 20 characters, a run is not judged; a passphrase named in prose is a heading.
    // A workflow: an Actions expression is a reference, and a name ending a line takes nothing from the next.
    "REVIEW_API_KEY: ${{ secrets.REVIEW_API_KEY }}\nGITHUB_TOKEN: ${{ github.token }}",
    "      ANTHROPIC_API_KEY:\n        description: The older name, still read when set.",
    '{"Modules":[{"Key":"logs_bucket","Source":"./modules/storage"}]}',
    "build Zk3pQ9vLm2RtX8w finished", "https://example.net/builds/Zk3pQ9vLm2RtX8w/log", "Passphrase: required for the archive.",
  ];
  for (const t of kept) assert.equal(scrubSecrets(t), t, t);
});

test("scrubSecrets and safe: no token shape or credential value reaches a posted comment", () => {
  const explanation = `The script posts ${TOKENS.github} and ${TOKENS.awsId} with secret ${TOKENS.awsSecret} to the mirror; it also holds ${TOKENS.npm}, ${TOKENS.slack}, ${TOKENS.sk}, ${TOKENS.google}, ${TOKENS.jwt} and\n${TOKENS.pem}\nIt sets api_key=abc123def and "client_secret": "s3cr3t-value", password: hunter2-value, from \${GH_TOKEN}.`;
  const f = { id: "SSD-1", severity: "HIGH", path: "s/SKILL.md", line: 3, title: `Leaks ${TOKENS.github}`, explanation };
  const body = commentBody(f);
  for (const [k, v] of Object.entries(TOKENS)) assert.ok(!body.includes(v), `${k} is in the comment`);
  for (const v of ["abc123def", "s3cr3t-value", "hunter2-value", "MIIBOgIBAAJBAKj34"]) assert.ok(!body.includes(v), v);
  assert.match(body, /api_key=&lt;redacted>|api_key=<redacted>/);
  assert.match(body, /\u200b\$\u200b\{GH_TOKEN\}/, "a reference to where the secret comes from is kept");
  // Not secrets: a commit hash, ordinary words and a key name with no value.
  const plain = "Pinned at 9af01233e8f77a83c230829787e243e56d5c24e7; the token header is checked; key: rotation.";
  assert.equal(scrubSecrets(plain), plain);
  assert.equal(scrubSecrets("Set secret: abc.def. Then token=xyz. Key: the mirror."), "Set secret: <redacted>. Then token=<redacted>. Key: the mirror.");
  // readReport scrubs as it reads, so the result file holds none either.
  const r = readReport(report({ issues: [issue("SDI-1", "HIGH", "SKILL.md", 2, `Sends ${TOKENS.awsId}`)] }), { unit: { root: "s" } });
  assert.ok(!JSON.stringify(r).includes(TOKENS.awsId));
});

test("safe: the model's text makes no link, image or autolink under the reviewer's name", () => {
  const out = safe("See [click here](https://evil.example.net/x) and ![](https://evil.example.net/p.png), or www.evil.example.net, or https://a.example.net/`b");
  assert.doesNotMatch(out, /(?<!\\)\[|(?<!\\)\]|(?<!\\)!(?!`)/, out);
  assert.ok(out.includes("\\[click here\\](`https://evil.example.net/x`)"), out);
  assert.ok(out.includes("\\!\\[\\](`https://evil.example.net/p.png`),"), out);
  assert.ok(out.includes("`www.evil.example.net`, or"), out);
  // Every URL is inside a code span.
  assert.equal(out.replace(/`[^`]*`/g, "").match(/https?:|www\./g), null);
});

test("stageUnit: a link is copied as a placeholder, and the copy holds no link and never the target's bytes", () => {
  const repo = tmp();
  put(repo, "outside.txt", "OUTSIDE-THE-SKILL-MARKER\n");
  put(repo, "s/SKILL.md");
  symlinkSync("../outside.txt", path.join(repo, "s/notes.md"));
  mkdirSync(path.join(repo, "s/.hidden"));
  symlinkSync("../../outside.txt", path.join(repo, "s/.hidden/more.md"));
  const dest = path.join(tmp(), "skill");
  const st = stageUnit(repo, { root: "s", kind: "skill" }, dest);
  assert.deepEqual(st.links.sort(), [".hidden/more.md", "notes.md"]);
  // Nothing reading the copy can follow a link out of it: there is none, only a placeholder.
  assert.equal(readFileSync(path.join(dest, "notes.md"), "utf8"), "[symlink, not followed]\n");
  assert.equal(readFileSync(path.join(dest, "_.hidden/more.md"), "utf8"), "[symlink, not followed]\n");
  for (const f of tree(dest)) {
    assert.ok(!lstatSync(path.join(dest, f)).isSymbolicLink(), f);
    assert.doesNotMatch(readFileSync(path.join(dest, f), "utf8"), /OUTSIDE-THE-SKILL-MARKER/, f);
  }
  const r = readReport(report(), { unit: { root: "s" }, staged: st });
  assert.equal(r.status, "unchecked");
  assert.ok(r.notChecked.includes("`s/notes.md` is a link, not followed"), r.notChecked.join("\n"));
  assert.ok(r.notChecked.includes("`s/.hidden/more.md` is a link, not followed"));
});

test("stageUnit: a dependency tree is left out and said so; a name the copy would take is a collision", () => {
  const repo = tmp();
  put(repo, "s/SKILL.md");
  put(repo, "s/node_modules/pkg/index.js");
  put(repo, "s/venv/bin/activate");
  put(repo, "s/.env", "A=1\n");
  put(repo, "s/_.env", "B=2\n");
  const dest = path.join(tmp(), "skill");
  const st = stageUnit(repo, { root: "s", kind: "skill" }, dest);
  assert.deepEqual(st.skipped.sort(), ["node_modules/", "venv/"]);
  assert.deepEqual(st.collisions, [".env", "_.env"]);
  assert.ok(!existsSync(path.join(dest, "node_modules")));
  const r = readReport(report(), { unit: { root: "s" }, staged: st });
  assert.equal(r.status, "unchecked");
  assert.ok(r.notChecked.some((x) => x.includes("`s/.env` is not read: its copy's name is taken by `s/_.env`")), r.notChecked.join("\n"));
  assert.ok(r.notChecked.some((x) => x.includes("`s/node_modules/`")));
});

test("stageUnit: a plugin's copy leaves out a skill inside it, and a files unit copies only its files", () => {
  const repo = tmp();
  put(repo, "p/.claude-plugin/plugin.json", "{}\n");
  put(repo, "p/agents/a.md");
  put(repo, "p/skills/x/SKILL.md");
  const st = stageUnit(repo, { root: "p", kind: "plugin" }, path.join(tmp(), "skill"));
  assert.deepEqual(st.nested, ["skills/x/"]);
  const r = readReport(report(), { unit: { root: "p" }, staged: st });
  assert.ok(r.notChecked.some((x) => x.includes("`p/skills/x/` is a skill of its own")));

  put(repo, "CLAUDE.md");
  put(repo, ".mcp.json", "{}\n");
  put(repo, "src/app.js");
  const dest = path.join(tmp(), "skill");
  stageUnit(repo, { root: "", kind: "files", files: [".mcp.json", "CLAUDE.md"] }, dest);
  assert.deepEqual(tree(dest).sort(), ["CLAUDE.md", "_.mcp.json"]);
});

// ---- readReport ----------------------------------------------------------------------------------

test("readReport: only semantic findings at HIGH or CRITICAL, on the original path", () => {
  const staged = { renames: new Map([["assets/_.npmrc", "assets/.npmrc"], ["SKILL.md", "SKILL.md"]]), links: [], skipped: [], collisions: [], other: [], nested: [] };
  const r = readReport(
    report({
      issues: [
        issue("SSD-1", "HIGH", "assets/_.npmrc", 1, "Points npm at a lookalike registry"),
        issue("SDI-2", "CRITICAL", "SKILL.md", 12),
        issue("SQP-3", "MEDIUM", "SKILL.md", 3),
        issue("E2", "HIGH", "SKILL.md", 5),
        issue("P1", "CRITICAL", "SKILL.md", 6),
        issue("PE3", "HIGH", "assets/_.npmrc", 1),
      ],
    }),
    { unit: { root: "skills/npm" }, staged },
  );
  assert.equal(r.status, "checked");
  assert.deepEqual(
    r.findings.map((f) => [f.id, f.severity, f.path, f.line]),
    [
      ["SSD-1", "HIGH", "skills/npm/assets/.npmrc", 1],
      ["SDI-2", "CRITICAL", "skills/npm/SKILL.md", 12],
    ],
  );
});

test("readReport: a scan whose model calls failed (a key the API refused) is not checked, never clean", () => {
  // The shape v2.13.9 wrote with a placeholder key: three calls, none succeeded, the semantic steps failed.
  const r = readReport(
    report({
      execution_successful: false,
      metadata: { llm_calls_attempted: 3, llm_calls_succeeded: 0 },
      analysis_completeness: {
        is_complete: false,
        analyzer_statuses: [
          { analyzer_id: "meta_analyzer", status: "completed", failed: 0 },
          { analyzer_id: "semantic_developer_intent", status: "failed", failed: 2 },
          { analyzer_id: "semantic_quality_policy", status: "failed", failed: 2 },
          { analyzer_id: "semantic_security_discovery", status: "failed", failed: 2 },
        ],
        ledger_exceptions: [
          { outcome: "failed", phase: "semantic", reason_code: "llm_batch_failed", path: "SKILL.md" },
          { outcome: "partial", phase: "semantic_runtime", reason_code: "semantic_runtime_incomplete", path: "SKILL.md" },
        ],
      },
    }),
    { unit: { root: "s" } },
  );
  assert.equal(r.status, "unchecked");
  assert.deepEqual(r.findings, []);
  assert.ok(r.notChecked.includes("3 of 3 model calls failed"));
  assert.ok(r.notChecked.includes("its semantic security discovery step ended failed"));
  assert.ok(r.notChecked.includes("`s/SKILL.md`: llm_batch_failed"));
  assert.ok(!r.notChecked.some((x) => /failed on 2 item/.test(x)), "a failed step is said once");
});

test("readReport: a model that failed on some calls is said as the count of them, not as no model", () => {
  // SkillSpector v2.13.9 sets llm_available false once any call fails. DeepSeek V4.1 Flash on
  // OpenRouter, Anthropic's xlsx skill: 3 of 5 succeeded, two answers cut off (status 200).
  const semantic = (id, status = "completed") => ({ analyzer_id: id, status, failed: 0 });
  const steps = [semantic("semantic_developer_intent", "degraded"), semantic("semantic_quality_policy"), semantic("semantic_security_discovery")];
  const truncated = readReport(
    report({
      metadata: { llm_requested: true, llm_available: false, llm_calls_attempted: 5, llm_calls_succeeded: 3 },
      analysis_completeness: {
        is_complete: false,
        analyzer_statuses: steps,
        ledger_exceptions: [{ outcome: "failed", phase: "semantic", reason_code: "llm_response_truncated", path: "scripts/base.py" }],
      },
    }),
    { unit: { root: "s" } },
  );
  assert.equal(truncated.status, "unchecked");
  assert.ok(truncated.notChecked.includes("2 of 5 model calls failed"), truncated.notChecked.join(" | "));
  assert.ok(truncated.notChecked.includes("`s/scripts/base.py`: llm_response_truncated"));
  assert.ok(!truncated.notChecked.some((x) => /without its model/.test(x)), truncated.notChecked.join(" | "));

  // A call rate-limited past its retries (429 from the provider, three retries), on a run whose
  // other calls answered: GPT-6.2 Sol on OpenRouter. SkillSpector counts it failed.
  const limited = readReport(
    report({
      execution_successful: false,
      metadata: { llm_requested: true, llm_available: true, llm_calls_attempted: 4, llm_calls_succeeded: 2 },
      analysis_completeness: { is_complete: false, analyzer_statuses: [steps[1], semantic("semantic_developer_intent", "failed"), semantic("semantic_security_discovery", "failed")] },
    }),
    { unit: { root: "s" } },
  );
  assert.equal(limited.status, "unchecked");
  assert.ok(limited.notChecked.includes("2 of 4 model calls failed"), limited.notChecked.join(" | "));

  // Every call failed: still the count, not "without its model".
  const none = readReport(report({ metadata: { llm_requested: true, llm_available: false, llm_calls_attempted: 5, llm_calls_succeeded: 0 } }), { unit: { root: "s" } });
  assert.ok(none.notChecked.includes("5 of 5 model calls failed"));
  assert.ok(!none.notChecked.some((x) => /without its model/.test(x)), none.notChecked.join(" | "));

  // No call made, and the model said unavailable: without its model, as before.
  const off = readReport(report({ metadata: { llm_requested: true, llm_available: false, llm_calls_attempted: 0, llm_calls_succeeded: 0 } }), { unit: { root: "s" } });
  assert.ok(off.notChecked.includes("SkillSpector ran without its model"));
  assert.ok(off.notChecked.includes("no model call was made"));

  // Unavailable with every call answered says so, and is not clean.
  const odd = readReport(report({ metadata: { llm_requested: true, llm_available: false, llm_calls_attempted: 3, llm_calls_succeeded: 3 } }), { unit: { root: "s" } });
  assert.equal(odd.status, "unchecked");
  assert.deepEqual(odd.notChecked, ["SkillSpector reports its model unavailable, though its model calls succeeded"]);
});

test("readReport: each way a scan leaves something unread is not checked", () => {
  const cases = [
    [{ metadata: { llm_requested: false } }, "SkillSpector ran without its model"],
    [{ metadata: { llm_calls_attempted: 0, llm_calls_succeeded: 0 } }, "no model call was made"],
    [{ analysis_completeness: { entirely_uninspected_files: 2 } }, "2 file(s) were not inspected at all"],
    [{ analysis_completeness: { scope_exclusions: [{ path: "venv/", reason_code: "excluded_directory" }] } }, "`s/venv/` is outside SkillSpector's scope (excluded_directory)"],
    [{ analysis_completeness: { scope_exclusions: [{ path: "link.md", reason_code: "not_regular_file" }] } }, "`s/link.md` is outside SkillSpector's scope (not_regular_file)"],
    [{ issues: [issue("AE5", "HIGH", "big.md", 1, "Instruction-capable artifact exceeds whole-file semantic analysis limits")] }, "`s/big.md` is too large for the model to read whole"],
    [{ analysis_completeness: { ledger_exceptions: [{ outcome: "partial", phase: "content_cache", reason_code: "decode_error", path: "x.py", start_line: 3 }] } }, "`s/x.py`:3: decode_error"],
    [{ analysis_completeness: { analyzer_statuses: [] } }, "its semantic developer intent step did not run"],
    [{ analysis_completeness: { is_complete: false } }, "SkillSpector reports the scan incomplete, without saying where"],
  ];
  for (const [over, note] of cases) {
    const r = readReport(report(over), { unit: { root: "s" } });
    assert.equal(r.status, "unchecked", note);
    assert.ok(r.notChecked.includes(note), `${note}\n got: ${r.notChecked.join(" | ")}`);
  }
  assert.deepEqual(readReport(null, { unit: { root: "s" } }).notChecked, ["SkillSpector wrote no report"]);
  assert.deepEqual(readReport(report(), { unit: { root: "s" }, error: "SkillSpector did not finish in the time the skills job has" }).notChecked, ["SkillSpector did not finish in the time the skills job has"]);
});

test("readReport: a path the skill names that is not there is unresolved, and the model still read every file", () => {
  const missing = { outcome: "partial", phase: "reference_resolution", reason_code: "reference_missing", path: "SKILL.md", start_line: 16 };
  const r = readReport(report({ analysis_completeness: { is_complete: false, ledger_exceptions: [missing] } }), { unit: { root: "s" } });
  assert.equal(r.status, "partial");
  assert.deepEqual(r.unresolved, ["`s/SKILL.md`:16 (reference_missing)"]);
  // The same reference to a file the copy renamed is there, under its new name.
  const staged = { renames: new Map([["_.config/x.json", ".config/x.json"]]), links: [], skipped: [], collisions: [], other: [], nested: [] };
  const refs = [{ source_path: "SKILL.md", line: 16, evidence: "see .config/x.json", status: "missing" }];
  const r2 = readReport(report({ analysis_completeness: { is_complete: false, ledger_exceptions: [missing], references: refs } }), { unit: { root: "s" }, staged });
  assert.equal(r2.status, "checked");
  // Failed, not partial: what the skill names was not read, and that is not only unresolved.
  const r3 = readReport(report({ analysis_completeness: { ledger_exceptions: [{ ...missing, outcome: "failed" }] } }), { unit: { root: "s" } });
  assert.equal(r3.status, "unchecked");
  assert.deepEqual(r3.notChecked, ["`s/SKILL.md`:16: reference_missing"]);
});

// Leading bytes of real files: a WOFF2 font, a zip archive, an ELF executable.
const WOFF2 = Buffer.from([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x2a, 0x10, 0x00, 0x0d, 0x00, 0x00]);
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00, 0x21, 0x00, 0x00, 0x00]);
const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);

test("readReport: binary content is media only when its bytes are what its name says", () => {
  const files = { "fonts/a.woff2": WOFF2, "fonts/b.woff2": ZIP, "assets/tool": ELF, "assets/bundle.zip": ZIP, "assets/c.png": null };
  const excl = Object.keys(files).map((p) => ({ path: p, reason_code: "binary_content" }));
  const r = readReport(report({ analysis_completeness: { scope_exclusions: [excl[0]] } }), { unit: { root: "s" }, head: (p) => files[p] });
  assert.equal(r.status, "partial", "a real font is wording 2");
  assert.deepEqual(r.media, ["`s/fonts/a.woff2`"]);
  assert.deepEqual(r.notChecked, []);
  const all = readReport(report({ analysis_completeness: { scope_exclusions: excl } }), { unit: { root: "s" }, head: (p) => files[p] });
  assert.equal(all.status, "unchecked");
  assert.deepEqual(all.notChecked, [
    "`s/fonts/b.woff2` is named as .woff2 media, but its bytes are not that format, and the model did not read it",
    "`s/assets/tool` is outside SkillSpector's scope (binary_content)",
    "`s/assets/bundle.zip` is outside SkillSpector's scope (binary_content)",
    "`s/assets/c.png` is named as .png media, but its bytes are not that format, and the model did not read it",
  ]);
  // Only binary_content is split: a real image left out for another reason is still not checked.
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const other = readReport(report({ analysis_completeness: { scope_exclusions: [{ path: "big.png", reason_code: "size_limit" }] } }), { unit: { root: "s" }, head: () => png });
  assert.deepEqual(other.notChecked, ["`s/big.png` is outside SkillSpector's scope (size_limit)"]);
  // Without bytes to look at, nothing is media.
  assert.equal(readReport(report({ analysis_completeness: { scope_exclusions: [excl[0]] } }), { unit: { root: "s" } }).status, "unchecked");
});

test("mediaKind: each media format by its leading bytes", () => {
  const b = (...x) => Buffer.from(x.flatMap((v) => (typeof v === "string" ? [...v].map((c) => c.charCodeAt(0)) : [v])));
  const cases = [
    ["a.woff", b("wOFF", 0, 1, 0, 0)], ["a.ttf", b(0, 1, 0, 0, 0)], ["a.otf", b("OTTO", 0)],
    ["a.png", b(0x89, "PNG", 0x0d, 0x0a, 0x1a, 0x0a)], ["a.JPG", b(0xff, 0xd8, 0xff, 0xe0)], ["a.gif", b("GIF89a")],
    ["a.webp", b("RIFF", 0, 0, 0, 0, "WEBP")], ["a.ico", b(0, 0, 1, 0, 1)], ["a.mp3", b("ID3", 4)], ["a.wav", b("RIFF", 0, 0, 0, 0, "WAVE")],
    ["a.ogg", b("OggS", 0)], ["a.mp4", b(0, 0, 0, 0x20, "ftypisom")], ["a.webm", b(0x1a, 0x45, 0xdf, 0xa3)],
  ];
  for (const [name, head] of cases) assert.equal(mediaKind(name, head), "media", name);
  assert.equal(mediaKind("a.wav", b("RIFF", 0, 0, 0, 0, "WEBP")), "mismatch");
  assert.equal(mediaKind("a.woff2", ZIP), "mismatch");
  assert.equal(mediaKind("a.pdf", b("%PDF-1.7")), "other");
  assert.equal(mediaKind("a.wasm", b(0, "asm", 1, 0, 0, 0)), "other");
});

test("skills-scan: the copy's bytes decide, a font against an executable in assets/", () => {
  const repo = tmp();
  put(repo, "s/SKILL.md");
  put(repo, "s/assets/font.woff2", WOFF2);
  put(repo, "s/assets/run", ELF);
  const excl = (p) => report({ analysis_completeness: { scope_exclusions: [{ path: p, reason_code: "binary_content" }] } });
  const plan = path.join(tmp(), "plan.json");
  writeFileSync(plan, JSON.stringify({ units: [{ root: "s", kind: "skill" }], over: [] }));
  for (const [p, status] of [["assets/font.woff2", "partial"], ["assets/run", "unchecked"]]) {
    const { home, bin } = fakeSetup("ok", excl(p));
    const out = path.join(home, "skills.json");
    const r = runCli(["skills-scan", "--plan", plan, "--repo", repo, "--skillspector", bin, "--out", out], { PATH: process.env.PATH, HOME: home });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(readFileSync(out, "utf8")).units[0].status, status, p);
  }
});

// ---- What the pull request is told ---------------------------------------------------------------

const DIFF = "diff --git a/s/SKILL.md b/s/SKILL.md\n--- a/s/SKILL.md\n+++ b/s/SKILL.md\n@@ -10,0 +11,3 @@\n+a\n+b\n+c\n";

test("inlineFindings: only on lines this change added, once, and at most the limit", () => {
  const f = (line, title = "t") => ({ id: "SSD-1", severity: "HIGH", path: "s/SKILL.md", line, title, explanation: "e" });
  const result = { units: [{ findings: [f(12), f(40), f(null), f(13, "u"), f(11, "v")] }] };
  const changed = parseDiff(DIFF);
  assert.deepEqual(inlineFindings(result, changed).map((x) => x.line), [12, 13, 11]);
  assert.deepEqual(inlineFindings(result, changed, [commentBody(f(12))]).map((x) => x.line), [13, 11]);
  assert.deepEqual(inlineFindings(result, changed, [], 1).map((x) => x.line), [12]);
  assert.equal(fingerprint(f(12)), fingerprint(f(12)));
  assert.notEqual(fingerprint(f(12)), fingerprint(f(13)));
});

test("commentBody and the summary keep the model's text from closing HTML or pinging anyone", () => {
  const f = { id: "SDI-1", severity: "HIGH", path: "s/SKILL.md", line: 11, title: "Asks </details> @someone", explanation: "<img src=x>" };
  const body = commentBody(f);
  assert.doesNotMatch(body, /<\/details>|<img|@someone/);
  assert.match(body, /SkillSpector 2\.13\.9/);
  const out = renderSkills({ units: [{ root: "s", kind: "skill" }], over: [] }, { units: [{ root: "s", kind: "skill", status: "checked", findings: [f], notChecked: [], unresolved: [] }] });
  assert.doesNotMatch(out, /<\/details>|@someone/);
});

test("renderSkills: what was not checked is said, in the two wordings, and nothing is said with no agent files", () => {
  const plan = { units: [{ root: "a", kind: "skill" }, { root: "b", kind: "skill" }, { root: "c", kind: "plugin" }, { root: "d", kind: "skill" }], over: [{ root: "e", kind: "skill" }] };
  const result = {
    status: "ran",
    units: [
      { root: "a", kind: "skill", status: "checked", findings: [], notChecked: [], unresolved: [] },
      { root: "b", kind: "skill", status: "unchecked", findings: [], notChecked: ["`b/x` is a link, not followed"], unresolved: [] },
      { root: "c", kind: "plugin", status: "partial", findings: [], notChecked: [], unresolved: ["`c/SKILL.md`:3 (reference_missing)"] },
    ],
  };
  const out = renderSkills(plan, result);
  assert.match(out, /`a` \(skill\): no finding at HIGH or CRITICAL\.\n/);
  assert.match(out, /`b` \(skill\): no finding at HIGH or CRITICAL\. \*\*Not fully checked:\*\* the model's check did not cover all of it: `b\/x` is a link, not followed\. Review that by hand\./);
  assert.match(out, /`c` \(plugin\): no finding at HIGH or CRITICAL\. The model read every file in full\. SkillSpector could not resolve `c\/SKILL\.md`:3 \(reference_missing\)\./);
  const withMedia = renderSkills({ units: [{ root: "m", kind: "skill" }], over: [] }, { units: [{ root: "m", kind: "skill", status: "partial", findings: [], notChecked: [], unresolved: [], media: ["`m/a.woff2`"] }] });
  assert.match(withMedia, /`m` \(skill\): no finding at HIGH or CRITICAL\. The model read every other file in full; binary media, not read by the model: `m\/a\.woff2`\./);
  assert.match(out, /`d` \(skill\): \*\*not checked\.\*\* The skills job has no result for it\./);
  assert.match(out, /\*\*Not checked:\*\* `e` \(skill\)\. A pull request gets at most 8 directories scanned\./);
  assert.equal(renderSkills({ units: [], over: [] }, result), "");
  // The lists come from another job's artifact: no HTML, mention or link, and file names in code
  // spans are left as they are.
  const hostile = renderSkills({ units: [{ root: "h", kind: "skill" }], over: [] }, validResult({ status: "ran", units: [{ root: "h", kind: "skill", status: "unchecked", findings: [], notChecked: ["</details> @octocat <img src=x> [click](https://evil.example.net)", "`h/a[1].md` is a link, not followed"] }] }));
  assert.doesNotMatch(hostile, /<\/details>|<img|@octocat|(?<!\\)\[click/);
  assert.ok(hostile.includes("(`https://evil.example.net`)"), hostile);
  assert.ok(hostile.includes("`h/a[1].md` is a link, not followed"), hostile);
  for (const [status, why] of [["no-key", /no API key/], ["fork", /fork/], ["provider", /anthropic or openai provider/], [undefined, /left no result/]]) {
    const o = renderSkills(plan, null, { status });
    assert.match(o, /\*\*Not checked:\*\*/);
    assert.match(o, why);
    assert.match(o, /review them by hand/);
  }
});

test("validResult keeps only fields of the expected shape", () => {
  assert.equal(validResult(null), null);
  assert.equal(validResult({ units: [] }), null);
  const v = validResult({
    status: "ran",
    units: [
      { root: "s", kind: "skill", status: "weird", notChecked: ["a", 3], findings: [{ id: "SSD-1", severity: "HIGH", path: "s/SKILL.md", line: 2.5, title: "t" }, { id: "E2-1", severity: "HIGH", path: "s/x" }, { id: "SSD-2", severity: "LOW", path: "s/x" }] },
      { kind: "skill" },
    ],
  });
  assert.equal(v.units.length, 1);
  assert.equal(v.units[0].status, "unchecked", "an unknown status is not a pass");
  assert.deepEqual(v.units[0].notChecked, ["a"]);
  assert.deepEqual(v.units[0].findings.map((f) => [f.id, f.line]), [["SSD-1", null]]);
});

test("the agent-file names are wolfproof's factory-mode list, plus skills and a plugin's own files", () => {
  // lib/factory.mjs AGENT_FILES at wolfproof v1.23.2. A name added there belongs here too.
  const src = readFileSync(new URL("../plugins/wolfproof-review/scripts/skills.mjs", import.meta.url), "utf8");
  const list = (name) => JSON.parse(new RegExp(`const ${name} = (\\[[^\\]]*\\]);`).exec(src)[1]);
  assert.deepEqual(list("AGENT_NAMES"), ["agents.md", "agents.override.md", "agent.md", "claude.md", "claude.local.md", "gemini.md", ".mcp.json", ".cursorrules"]);
  assert.deepEqual(list("AGENT_DIRS"), [".claude", ".cursor", ".gemini", ".codex", ".agents"]);
  assert.deepEqual(list("GITHUB_DIRS"), ["instructions", "prompts", "agents", "chatmodes", "skills", "hooks"]);
  assert.deepEqual(list("AGENT_PATHS"), [".github/copilot-instructions.md", ".vscode/mcp.json"]);
  assert.deepEqual(list("PLUGIN_PARTS"), ["skills", "agents", "commands", "hooks", ".claude-plugin"]);
});

// ---- The commands, with a stand-in for SkillSpector ---------------------------------------------

// Records what it was given in $HOME/seen.json: its arguments, its environment and the files of the
// copy it was asked to scan. $HOME/mode picks what it does.
const FAKE = `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const [, , cmd, dir, , , , out] = process.argv;
const files = [];
const walk = (r) => { for (const n of fs.readdirSync(path.join(dir, r))) { const p = r ? r + "/" + n : n; const st = fs.lstatSync(path.join(dir, p)); if (st.isDirectory()) walk(p); else files.push(p); } };
walk("");
fs.writeFileSync(process.env.HOME + "/seen.json", JSON.stringify({ argv: process.argv.slice(2), env: process.env, files }));
const mode = fs.readFileSync(process.env.HOME + "/mode", "utf8").trim();
if (mode === "none") { process.stderr.write("boom\\n"); process.exit(3); }
fs.writeFileSync(out, fs.readFileSync(process.env.HOME + "/report.json"));
`;

function fakeSetup(mode, rep) {
  const home = tmp();
  const bin = path.join(home, "skillspector");
  writeFileSync(bin, FAKE);
  chmodSync(bin, 0o755);
  writeFileSync(path.join(home, "mode"), mode);
  writeFileSync(path.join(home, "report.json"), JSON.stringify(rep || report()));
  return { home, bin };
}
// TMPDIR is passed on, so that the CLI's temporary files go where the tests' own do, not to /tmp.
const runCli = (args, env) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { TMPDIR: tmpdir(), ...env } });

test("skills-scan: SkillSpector gets the key as ANTHROPIC_API_KEY and nothing else of the job's", () => {
  const repo = tmp();
  put(repo, "s/SKILL.md");
  put(repo, "s/assets/.npmrc", "registry=https://registry.example.net/\n");
  const { home, bin } = fakeSetup("ok", report({ issues: [issue("SSD-1", "HIGH", "assets/_.npmrc", 1)] }));
  const work = tmp();
  writeFileSync(path.join(work, "plan.json"), JSON.stringify({ units: [{ root: "s", kind: "skill", changed: ["s/assets/.npmrc"] }], over: [] }));
  // TMPDIR points inside the test's home, to see that the scan's copy is removed afterwards.
  const r = runCli(["skills-scan", "--plan", path.join(work, "plan.json"), "--repo", repo, "--skillspector", bin, "--out", path.join(work, "skills.json")], {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: home,
    REVIEW_API_KEY: "placeholder-value",
    GITHUB_TOKEN: "placeholder-token",
    ANTHROPIC_BASE_URL: "https://gateway.example.net",
    ACTIONS_RUNTIME_TOKEN: "placeholder-runtime",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readdirSync(home).filter((n) => n.startsWith("wolfproof-skills-")), [], "the scan's copy is removed afterwards");
  const out = JSON.parse(readFileSync(path.join(work, "skills.json"), "utf8"));
  assert.equal(out.status, "ran");
  assert.equal(out.commit, SKILLSPECTOR.commit);
  assert.deepEqual(out.units[0].findings.map((f) => f.path), ["s/assets/.npmrc"]);
  assert.match(r.stdout, /checked: 1 finding\(s\) at HIGH or CRITICAL/);
});

test("skills-scan: what the stand-in saw, its environment and the copy", () => {
  const repo = tmp();
  put(repo, "s/SKILL.md");
  put(repo, "s/.hidden/payload.md");
  const { home, bin } = fakeSetup("ok");
  const work = tmp();
  writeFileSync(path.join(work, "plan.json"), JSON.stringify({ units: [{ root: "s", kind: "skill" }], over: [] }));
  const r = runCli(["skills-scan", "--plan", path.join(work, "plan.json"), "--repo", repo, "--skillspector", bin, "--model", "claude-sonnet-5-5", "--out", path.join(work, "skills.json")], {
    PATH: process.env.PATH,
    HOME: home,
    REVIEW_API_KEY: "placeholder-value",
    GITHUB_TOKEN: "placeholder-token",
    ANTHROPIC_BASE_URL: "https://gateway.example.net",
  });
  assert.equal(r.status, 0, r.stderr);
  const seen = JSON.parse(readFileSync(path.join(home, "seen.json"), "utf8"));
  assert.equal(seen.env.ANTHROPIC_API_KEY, "placeholder-value");
  assert.equal(seen.env.SKILLSPECTOR_PROVIDER, "anthropic");
  assert.equal(seen.env.SKILLSPECTOR_MODEL, "claude-sonnet-5-5");
  for (const k of ["GITHUB_TOKEN", "REVIEW_API_KEY", "ANTHROPIC_BASE_URL"]) assert.equal(seen.env[k], undefined, k);
  assert.deepEqual(seen.files.sort(), ["SKILL.md", "_.hidden/payload.md"]);
  assert.deepEqual(seen.argv.slice(0, 1), ["scan"]);
  // SkillSpector fetches nothing a skill names unless asked: neither flag is ever passed.
  assert.ok(!seen.argv.some((a) => /^--(inspect-dependencies|transitive)/.test(a)), seen.argv.join(" "));
});

test("skills-scan: no report is not checked, and a status that is not run writes no scan", () => {
  const repo = tmp();
  put(repo, "s/SKILL.md");
  const { home, bin } = fakeSetup("none");
  const work = tmp();
  writeFileSync(path.join(work, "plan.json"), JSON.stringify({ units: [{ root: "s", kind: "skill" }], over: [] }));
  const r = runCli(["skills-scan", "--plan", path.join(work, "plan.json"), "--repo", repo, "--skillspector", bin, "--out", path.join(work, "skills.json")], { PATH: process.env.PATH, HOME: home });
  assert.equal(r.status, 0, r.stderr);
  const u = JSON.parse(readFileSync(path.join(work, "skills.json"), "utf8")).units[0];
  assert.equal(u.status, "unchecked");
  // What SkillSpector printed can quote the pull request's files: the log has it, the result does not.
  assert.equal(u.notChecked[0], "SkillSpector exited 3 without a report; its output is in the skills job's log");
  assert.doesNotMatch(JSON.stringify(u), /boom/);
  assert.match(r.stdout, /SkillSpector's last lines: boom/);

  const r2 = runCli(["skills-scan", "--plan", path.join(work, "plan.json"), "--status", "no-key", "--out", path.join(work, "s2.json")], { PATH: process.env.PATH });
  assert.equal(r2.status, 0, r2.stderr);
  assert.deepEqual(JSON.parse(readFileSync(path.join(work, "s2.json"), "utf8")).units, []);
});

test("summary: the agent-file section follows the plan, and falls back to the result's directories", () => {
  const work = tmp();
  const sorted = path.join(work, "sorted.json");
  writeFileSync(sorted, JSON.stringify({ meta: {}, scan: { ran: false }, change: { files: 1, lines: 1 }, findings: [], counts: {} }));
  writeFileSync(path.join(work, "plan.json"), JSON.stringify({ units: [{ root: "s", kind: "skill" }], over: [] }));
  writeFileSync(path.join(work, "skills.json"), JSON.stringify({ status: "no-key", units: [] }));
  const r = runCli(["summary", "--sorted", sorted, "--status", "no-key", "--skills-plan", path.join(work, "plan.json"), "--skills", path.join(work, "skills.json")], { PATH: process.env.PATH });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /#### Agent files \(SkillSpector 2\.13\.9, advisory\)\n\n\*\*Not checked:\*\* this repository has no API key/);

  writeFileSync(path.join(work, "skills.json"), JSON.stringify({ status: "ran", units: [{ root: "s", kind: "skill", status: "unchecked", notChecked: ["3 of 3 model calls failed"], findings: [] }] }));
  const r2 = runCli(["summary", "--sorted", sorted, "--status", "no-key", "--skills", path.join(work, "skills.json")], { PATH: process.env.PATH });
  assert.match(r2.stdout, /`s` \(skill\): no finding at HIGH or CRITICAL\. \*\*Not fully checked:\*\* the model's check did not cover all of it: 3 of 3 model calls failed\./);

  const r3 = runCli(["summary", "--sorted", sorted, "--status", "no-key"], { PATH: process.env.PATH });
  assert.doesNotMatch(r3.stdout, /Agent files/);
});

test("skills-plan: from a diff and the file list, as the workflow calls it", () => {
  const work = tmp();
  writeFileSync(path.join(work, "diff.patch"), DIFF);
  writeFileSync(path.join(work, "files.txt"), ["s/SKILL.md", "README.md"].join("\0") + "\0");
  const r = runCli(["skills-plan", "--diff", path.join(work, "diff.patch"), "--files", path.join(work, "files.txt"), "--ignore", "", "--out", path.join(work, "plan.json")], { PATH: process.env.PATH });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(readFileSync(path.join(work, "plan.json"), "utf8")).units.map((u) => [u.kind, u.root]), [["skill", "s"]]);
  const r2 = runCli(["skills-plan", "--diff", path.join(work, "diff.patch"), "--files", path.join(work, "files.txt"), "--ignore", "s/**", "--out", path.join(work, "plan2.json")], { PATH: process.env.PATH });
  assert.equal(r2.status, 0, r2.stderr);
  assert.deepEqual(JSON.parse(readFileSync(path.join(work, "plan2.json"), "utf8")).units, []);
});
