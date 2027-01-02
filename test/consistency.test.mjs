// The versions this repository pins, in the several places each one is written, agree.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const workflow = read(".github/workflows/review.yml");
const envValue = (name) => new RegExp(`^  ${name}: (\\S+)$`, "m").exec(workflow)?.[1];

test("the workflow's wolfproof version matches its uses: pins and the rulebook copy", () => {
  const wolfproof = envValue("WOLFPROOF_VERSION");
  assert.match(wolfproof, /^v\d+\.\d+\.\d+$/);
  const pins = [...workflow.matchAll(/uses: tjwitko\/wolfproof(?:\/[^@\s]*)?@(\S+)/g)].map((m) => m[1]);
  // The scanners and the scan, at the head and at the base.
  assert.deepEqual(pins, Array(4).fill(wolfproof));
  assert.equal(JSON.parse(read("plugins/wolfproof-review/rulebook/SOURCE.json")).tag, wolfproof);
  // The commit the tag points to, which --setup installs and CI checks the tag still points to.
  assert.match(JSON.parse(read("plugins/wolfproof-review/rulebook/SOURCE.json")).commit, /^[0-9a-f]{40}$/);
});

test("the workflow's own version matches the plugin's and the README's", () => {
  const review = envValue("REVIEW_VERSION");
  const plugin = JSON.parse(read("plugins/wolfproof-review/.claude-plugin/plugin.json")).version;
  assert.equal(review, `v${plugin}`);
  const readmePins = [...read("README.md").matchAll(/wolfproof-review\/\.github\/workflows\/review\.yml@(\S+)/g)].map((m) => m[1]);
  assert.ok(readmePins.length > 0);
  for (const p of readmePins) assert.equal(p, review);
  assert.match(workflow, new RegExp(`review\\.yml@${review.replace(/\./g, "\\.")}\\n`));
});

test("every third-party action is pinned to a full commit SHA", () => {
  for (const file of [".github/workflows/review.yml", ".github/workflows/ci.yml"]) {
    for (const [, ref] of read(file).matchAll(/uses: ([^\s#]+)/g)) {
      if (ref.startsWith("./") || ref.startsWith("tjwitko/") || ref.startsWith("docker://")) continue;
      assert.match(ref, /@[0-9a-f]{40}$/, `${file}: ${ref}`);
    }
  }
});

test("PLAN.md names the versions the workflows pin", () => {
  // Dependabot moves the pins; this keeps PLAN's "Pinned:" line from going stale behind it.
  const line = /^- Pinned: ([\s\S]*?)\.\n/m.exec(read("PLAN.md"))?.[1];
  assert.ok(line, "PLAN.md has a \"- Pinned:\" line");
  const named = [...line.matchAll(/`([\w./-]+)` (v\d+\.\d+\.\d+)/g)];
  assert.ok(named.length >= 4, line);
  const workflows = read(".github/workflows/review.yml") + read(".github/workflows/ci.yml");
  for (const [, action, version] of named) {
    const pinned = [...workflows.matchAll(/uses: ([\w.-]+\/[\w.-]+)@[0-9a-f]{40} # (v\S+)/g)]
      .filter(([, ref]) => ref === action || ref.endsWith(`/${action}`))
      .map((m) => m[2]);
    assert.ok(pinned.length > 0, `no workflow pins ${action}`);
    assert.deepEqual([...new Set(pinned)], [version], `PLAN.md says ${action} ${version}`);
  }
});

test("the marketplace lists the plugin at its folder", () => {
  const market = JSON.parse(read(".claude-plugin/marketplace.json"));
  const plugin = JSON.parse(read("plugins/wolfproof-review/.claude-plugin/plugin.json"));
  assert.deepEqual(market.plugins.map((p) => [p.name, p.source]), [[plugin.name, "./plugins/wolfproof-review"]]);
});

test("the plugin's hooks run scripts that exist, on the commands that open a pull request", () => {
  const hooks = JSON.parse(read("plugins/wolfproof-review/hooks/hooks.json")).hooks;
  assert.deepEqual(Object.keys(hooks), ["PreToolUse"]);
  const handlers = hooks.PreToolUse.flatMap((m) => {
    assert.equal(m.matcher, "Bash");
    return m.hooks;
  });
  assert.deepEqual(handlers.map((h) => h.if), ["Bash(gh pr create*)", "Bash(gh pr new*)"]);
  for (const h of handlers) {
    const [, script] = /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/(\S+)"$/.exec(h.command) || [];
    assert.ok(script, h.command);
    read(`plugins/wolfproof-review/${script}`);
  }
});

test("the reviewer's tools are read-only, and only the review step holds the key", async () => {
  // Locally, Claude Code runs the agent with these tools; in the workflow, agent.mjs's four.
  for (const name of ["wolfproof-reviewer", "wolfproof-auditor"]) {
    assert.match(read(`plugins/wolfproof-review/agents/${name}.md`), /^tools: Read, Grep, Glob$/m, name);
  }
  const { TOOLS } = await import("../plugins/wolfproof-review/scripts/agent.mjs");
  assert.deepEqual(TOOLS.map((t) => t.name), ["read_file", "grep", "glob", "create_inline_comment"]);
  for (const file of [".github/workflows/review.yml", ".github/workflows/ci.yml", ".github/workflows/self-review.yml"]) {
    assert.doesNotMatch(read(file), /claude-code-action/, file);
  }
  // Each step of the review job, by name: only "Review" has the key in its environment.
  const [jobHead, ...steps] = workflow.slice(workflow.indexOf("  review:\n")).split(/\n      - name: /);
  assert.doesNotMatch(jobHead, /secrets\./, "the review job's own env holds no secret");
  // The decide step only learns whether a key exists (HAS_KEY, true or false).
  const withKey = steps.filter((st) => st.split("\n").some((l) => /secrets\.(REVIEW|ANTHROPIC)_API_KEY/.test(l) && !/^\s*HAS_KEY:/.test(l)));
  assert.deepEqual(withKey.map((st) => st.split("\n")[0]), ["Review"]);
  assert.match(workflow, /node "\$CLI" run --provider/);
});

test("the ANTHROPIC_API_KEY fallback holds only for Anthropic's own API, never for a base-url", () => {
  const uses = workflow.match(/secrets\.ANTHROPIC_API_KEY[^\n]*/g) || [];
  const lines = workflow.split("\n").filter((l) => l.includes("secrets.ANTHROPIC_API_KEY"));
  assert.equal(uses.length, 4, "HAS_KEY and the key, in the review job and in the skills job");
  for (const l of lines) assert.match(l, /inputs\.provider == 'anthropic' && inputs\.base-url == '' && secrets\.ANTHROPIC_API_KEY/, l.trim());
  assert.match(workflow, /^ {10}HAS_KEY: \$\{\{ secrets\.REVIEW_API_KEY != '' \|\| \(inputs\.provider == 'anthropic' && inputs\.base-url == '' && secrets\.ANTHROPIC_API_KEY != ''\) \}\}$/m);
  assert.match(workflow, /^ {10}REVIEW_API_KEY: \$\{\{ secrets\.REVIEW_API_KEY \|\| \(inputs\.provider == 'anthropic' && inputs\.base-url == '' && secrets\.ANTHROPIC_API_KEY\) \|\| '' \}\}$/m);
});

test("the skills job: a read-only token, the key in its scan step only, SkillSpector at the pinned commit", async () => {
  const job = workflow.slice(workflow.indexOf("\n  skills:\n"), workflow.indexOf("\n  review:\n"));
  assert.ok(job.length > 100, "a skills job before the review job");
  assert.match(job, /\n    permissions:\n      contents: read\n    env:/);
  assert.doesNotMatch(job, /github\.token|GITHUB_TOKEN|pull-requests/);
  const [head, ...steps] = job.split(/\n      - name: /);
  assert.doesNotMatch(head, /secrets\./);
  const withKey = steps.filter((st) => st.split("\n").some((l) => /secrets\.(REVIEW|ANTHROPIC)_API_KEY/.test(l) && !/^\s*HAS_KEY:/.test(l)));
  assert.deepEqual(withKey.map((st) => st.split("\n")[0]), ["Scan the agent files"]);
  // The review step's key, by the same expression: the older name only for Anthropic's own API.
  assert.match(withKey[0], /\n {10}REVIEW_API_KEY: \$\{\{ secrets\.REVIEW_API_KEY \|\| \(inputs\.provider == 'anthropic' && inputs\.base-url == '' && secrets\.ANTHROPIC_API_KEY\) \|\| '' \}\}\n/);
  // review.mjs is told the provider and base-url, and only a provider the review job refuses is skipped.
  assert.match(withKey[0], /\n {10}PROVIDER: \$\{\{ inputs\.provider \}\}\n {10}BASE_URL: \$\{\{ inputs\.base-url \}\}\n/);
  assert.match(withKey[0], /--provider "\$PROVIDER" --base-url "\$BASE_URL" --model "\$MODEL"/);
  assert.match(job, /elif \[ "\$PROVIDER" != anthropic \] && \[ "\$PROVIDER" != openai \]; then status=provider/);
  assert.doesNotMatch(job, /-n "\$BASE_URL"/);
  // Every checkout keeps no credentials, and the pull request's history is gone before the scan.
  assert.equal((job.match(/uses: actions\/checkout@/g) || []).length, 3);
  assert.equal((job.match(/persist-credentials: false/g) || []).length, 3);
  assert.match(job, /rm -rf pr-head\/\.git\n/);
  const { SKILLSPECTOR } = await import("../plugins/wolfproof-review/scripts/skills.mjs");
  assert.match(job, new RegExp(`repository: ${SKILLSPECTOR.repository}\\n\\s+ref: ${SKILLSPECTOR.commit} # v${SKILLSPECTOR.version.replace(/\./g, "\\.")}\\n`));
  assert.match(job, /run: uv sync --frozen --no-dev --project \.skillspector\n/);
  // CI installs it the same way, from the same commit, with the same uv.
  const ci = read(".github/workflows/ci.yml");
  for (const text of [job, ci]) {
    assert.match(text, new RegExp(`ref: ${SKILLSPECTOR.commit} # v${SKILLSPECTOR.version.replace(/\./g, "\\.")}\\n`));
    assert.match(text, /uses: astral-sh\/setup-uv@36300bab3f61b84e19f32b6bd26b7897f3c7e951 # v10\.4\.2\n\s+with:\n\s+version: 0\.13\.15\n/);
  }
  // The review job posts, after the check of where the model's own comments landed.
  const review = workflow.slice(workflow.indexOf("\n  review:\n"));
  assert.match(review, /\n    needs: \[scan, scan-base, skills\]\n/);
  assert.ok(review.indexOf("- name: Post the agent-file findings") > review.indexOf("- name: Check where the comments landed"));
  assert.ok(review.indexOf("- name: Keep only the agent-file result") > review.indexOf("- name: Download the agent-file check"));
  // With no agent files changed there is no artifact: the download is skipped, not failed.
  assert.match(job, /\n    outputs:\n      status: \$\{\{ steps\.plan\.outputs\.status \}\}\n/);
  // The upload's condition is the same, so whenever the review job asks, there is something to fetch.
  assert.match(job, /- name: Hand the result to the review job\n        id: handed\n        if: \$\{\{ !cancelled\(\) && steps\.plan\.outputs\.status != '' && steps\.plan\.outputs\.status != 'none' \}\}\n/);
  assert.match(review, /find \.wolfproof-review-skills -mindepth 1 -maxdepth 1 \\\( ! -type f -o ! -name skills\.json \\\) -exec rm -rf \{\} \+/);
});

test("the review has an input-token budget, checked and passed to the run", () => {
  assert.match(workflow, /max-input-tokens:\n\s+description: [^\n]+\n\s+type: number\n\s+default: 1000000\n/);
  assert.match(workflow, /BUDGET" =~ \^\[1-9\]\[0-9\]\{0,9\}\$/);
  assert.match(workflow, /--max-input-tokens "\$BUDGET"/);
  assert.match(read("plugins/wolfproof-review/scripts/review.mjs"), /const DEFAULT_MAX_INPUT_TOKENS = 1000000;/);
});

test("an unfinished review: an input the plan checks, a last step that alone can fail the job, and outputs for the caller", () => {
  assert.match(workflow, /\n      on-unfinished:\n\s+description: [^\n]+\n\s+type: string\n\s+default: warn\n/);
  assert.match(workflow, /if \[ "\$ON_UNFINISHED" != warn \] && \[ "\$ON_UNFINISHED" != fail \]; then\n\s+echo "::error::on-unfinished is warn or fail/);
  // The step is the job's last, runs unless the job was cancelled, and is not allowed to fail quietly.
  const steps = workflow.slice(workflow.indexOf("\n  review:\n")).split(/\n      - name: /).slice(1);
  const last = steps.at(-1);
  assert.match(last, /^Say whether the review finished\n\s+id: outcome\n\s+if: \$\{\{ !cancelled\(\) \}\}\n/);
  assert.doesNotMatch(last, /continue-on-error/);
  assert.match(last, /node "\$CLI" outcome "\$\{args\[@\]\}" --plan="\$STATUS" --on-unfinished="\$ON_UNFINISHED"/);
  // The summary is posted before it, and told the mode, so the comment says what the check did.
  assert.match(steps.at(-2), /^Post the summary\n[\s\S]*summary "\$\{args\[@\]\}" --status "\$status" --on-unfinished="\$ON_UNFINISHED" --post/);
  // The job hands the step's outputs to the workflow, and the workflow to its caller.
  assert.match(workflow, /\n    outputs:\n      finished: \$\{\{ steps\.outcome\.outputs\.finished \}\}\n      outcome: \$\{\{ steps\.outcome\.outputs\.outcome \}\}\n/);
  assert.match(workflow, /\n      finished:\n\s+description: [^\n]+\n\s+value: \$\{\{ jobs\.review\.outputs\.finished \}\}\n/);
  assert.match(workflow, /\n      outcome:\n\s+description: [^\n]+\n\s+value: \$\{\{ jobs\.review\.outputs\.outcome \}\}\n/);
  // The README gives the input and both outputs, and this repository's own reviews ask for fail.
  const readme = read("README.md");
  assert.match(readme, /\| `on-unfinished` \| `warn` \|/);
  assert.match(readme, /`finished`/);
  assert.match(read(".github/workflows/self-review.yml"), /\n      on-unfinished: fail\n/);
});

test("the review job keeps only the scan's own files, and reads its own results only when it ran", () => {
  const review = workflow.slice(workflow.indexOf("  review:\n"));
  const download = review.indexOf("- name: Download the scan");
  const trim = review.indexOf("- name: Keep only the scan's own files");
  const sort = review.indexOf("- name: Sort the findings");
  assert.ok(download > 0 && trim > download && sort > trim, "the trim runs after the download and before anything reads the files");
  assert.match(review, /find "\$IN" -mindepth 1 -maxdepth 1 \\\( ! -type f -o ! \\\( -name diff\.patch -o -name files\.txt -o -name result\.json -o -name meta\.json \\\) \\\) -exec rm -rf \{\} \+/);
  assert.match(workflow, /# Earlier steps ran the pull request's code[^\n]*\n {10}rm -rf "\$out"\n {10}mkdir -p "\$out"/);
  assert.match(review, /if \[ "\$STATUS" = run \]; then\n\s+\[ -f "\$IN\/run\.json" \]/);
  assert.match(review, /HEAD_SHA: \$\{\{ github\.event\.pull_request\.head\.sha \}\}[\s\S]*--head "\$HEAD_SHA"/);
});

test("the review job computes the diff from the pull request's commits, and everything uses it", () => {
  const review = workflow.slice(workflow.indexOf("  review:\n"));
  const at = (name) => review.indexOf(`- name: ${name}`);
  const trim = at("Keep only the scan's own files");
  const history = at("Check out the pull request's history, for the diff");
  const compute = at("Compute the change");
  assert.ok(trim > 0 && history > trim && compute > history, "after the artifact is trimmed");
  for (const later of ["Sort the findings", "Build the prompt", "Review", "Check where the comments landed"]) {
    assert.ok(at(later) > compute, `${later} comes after the diff is computed`);
  }
  const step = (name) => review.slice(at(name), review.indexOf("\n      - name: ", at(name) + 1));
  // The history: the head's full history, no stored credentials, in a folder the model cannot read.
  assert.match(step("Check out the pull request's history, for the diff"), /ref: \$\{\{ github\.event\.pull_request\.head\.sha \}\}\n\s+path: \.wolfproof-review-git\n\s+fetch-depth: 0\n\s+persist-credentials: false/);
  const c = step("Compute the change");
  assert.match(c, /BASE_SHA: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/);
  assert.match(c, /merge-base "\$BASE_SHA" "\$HEAD_SHA"/);
  assert.match(c, /--attr-source="\$noattr" -c core\.quotePath=false diff --no-color --no-ext-diff -U0 -M "\$base" "\$HEAD_SHA" > "\$RUNNER_TEMP\/diff\.patch"/);
  assert.match(c, /mv "\$RUNNER_TEMP\/diff\.patch" "\$IN\/diff\.patch"/);
  assert.match(c, /mv "\$RUNNER_TEMP\/files\.txt" "\$IN\/files\.txt"/);
  assert.match(c, /rm -rf "\$d"/);
  assert.match(c, /\.diffMismatch = \$mismatch/);
  // The scan job's diff command is the same one, so on an honest run the two agree: the same flags, and
  // attributes from the same empty tree, so a .gitattributes in the pull request hides no lines.
  const scan = workflow.slice(0, workflow.indexOf("  review:\n"));
  const cmd = (text, git, out) => {
    const m = new RegExp(`^ *noattr=\\$\\(${git} hash-object -t tree /dev/null\\)\\n *${git} (--attr-source="\\$noattr" .*) > "${out}/diff\\.patch"$`, "m").exec(text);
    assert.ok(m, `the diff command writing ${out}/diff.patch`);
    return m[1];
  };
  assert.equal(cmd(c, 'git -C "\\$d"', "\\$RUNNER_TEMP"), cmd(scan, "git", "\\$out"));
  // The file list: names as they are, NUL-ended, in both jobs (a quoted name matches no file).
  assert.match(scan, /^ *git ls-files -z > "\$out\/files\.txt"$/m);
  assert.match(c, /^ *git -C "\$d" ls-files -z > "\$RUNNER_TEMP\/files\.txt"$/m);
  assert.match(read("plugins/wolfproof-review/scripts/review.mjs"), /git\(\["ls-files", "-z"\], cwd\)/);
  // Every reader takes $IN/diff.patch, which is now this job's own.
  assert.match(step("Sort the findings"), /--diff "\$IN\/diff\.patch" --files "\$IN\/files\.txt"/);
  assert.match(step("Build the prompt"), /--diff "\$IN\/diff\.patch"/);
  assert.match(step("Review"), /--diff "\$IN\/diff\.patch"/);
  assert.match(step("Check where the comments landed"), /--diff "\$IN\/diff\.patch"/);
  assert.doesNotMatch(step("Review"), /wolfproof-review-git/, "the model's tools never get the history");
});

for (const [what, c] of Object.entries({
  "the agent-file result": {
    job: "skills", until: "review", needs: "skills", dir: ".wolfproof-review-skills", file: "skills.json", warning: "The agent-file result is not the one the skills job handed over",
    download: "Download the agent-file check", keep: "Keep only the agent-file result", made: "wolfproof-skills/skills.json",
  },
  "the base's scan": {
    job: "scan-base", until: "skills", needs: "scan-base", dir: ".wolfproof-review-base", file: "base-result.json", warning: "The base's scan is not the one the scan-base job handed over",
    download: "Download the base's scan", keep: "Keep only the base's result", made: "wolfproof.json",
  },
})) test(`${what} is the one its job handed over, by artifact ID and SHA-256`, () => {
  const stepOf = (job, name) => {
    const step = job.split(/\n      - name: /).find((st) => st.startsWith(`${name}\n`));
    assert.ok(step, name);
    return step;
  };
  const script = (step) => /\n        run: \|\n((?: {10}.*(?:\n|$)|\n)+)/.exec(step)[1].replace(/^ {10}/gm, "");
  const from = workflow.slice(workflow.indexOf(`\n  ${c.job}:\n`), workflow.indexOf(`\n  ${c.until}:\n`));
  const review = workflow.slice(workflow.indexOf("\n  review:\n"));
  assert.match(from, /\n      artifact: \$\{\{ steps\.handed\.outputs\.artifact-id \}\}\n      sha256: \$\{\{ steps\.digest\.outputs\.sha256 \}\}\n/);
  assert.match(stepOf(from, "Hand the result to the review job"), /\n        id: handed\n/);
  const download = stepOf(review, c.download);
  // Without an ID the action would fetch every artifact of the run, so then it does not start.
  assert.ok(download.includes(`\n        if: needs.${c.needs}.outputs.artifact != ''\n`));
  assert.ok(download.includes(`\n          artifact-ids: \${{ needs.${c.needs}.outputs.artifact }}\n          path: ${c.dir}\n`));
  assert.doesNotMatch(download, /\n          (name|pattern):/);
  const keep = stepOf(review, c.keep);
  assert.ok(keep.includes(`\n          SHA256: \${{ needs.${c.needs}.outputs.sha256 }}\n`));

  // The two steps themselves, one after the other.
  const dir = mkdtempSync(path.join(tmpdir(), "handed-over-"));
  try {
    const sh = (text, env) => execFileSync("bash", ["-e", "-c", text], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, RUNNER_TEMP: dir, ...env } });
    const result = path.join(dir, c.made);
    mkdirSync(path.dirname(result), { recursive: true });
    writeFileSync(result, '{"status":"ran"}\n');
    writeFileSync(path.join(dir, "output"), "");
    sh(script(stepOf(from, "Note the result's SHA-256")), { GITHUB_OUTPUT: path.join(dir, "output"), RESULT: result });
    const sha = /^sha256=([0-9a-f]{64})\n$/.exec(readFileSync(path.join(dir, "output"), "utf8"))[1];
    const got = path.join(dir, c.dir, c.file);
    const arrive = (text, env) => {
      rmSync(path.dirname(got), { recursive: true, force: true });
      if (text !== null) {
        mkdirSync(path.dirname(got));
        writeFileSync(got, text);
        writeFileSync(path.join(path.dirname(got), "other"), "");
      }
      const out = sh(script(keep), env);
      return { out, kept: readdirSync(path.dirname(got)) };
    };
    assert.deepEqual(arrive('{"status":"ran"}\n', { SHA256: sha }).kept, [c.file]);
    for (const [text, env] of [['{"status":"run"}\n', { SHA256: sha }], ['{"status":"ran"}\n', { SHA256: "" }]]) {
      const r = arrive(text, env);
      assert.deepEqual(r.kept, []);
      assert.ok(r.out.startsWith(`::warning::${c.warning}`), r.out);
    }
    const none = arrive(null, { SHA256: "" });
    assert.deepEqual([none.kept, /::warning::/.test(none.out)], [[], false]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the base is scanned only when asked for, as the head is, by a job that runs nothing of the pull request", () => {
  const job = (name, next) => workflow.slice(workflow.indexOf(`\n  ${name}:\n`), workflow.indexOf(`\n  ${next}:\n`));
  const base = job("scan-base", "skills");
  const head = job("scan", "scan-base");
  const review = workflow.slice(workflow.indexOf("\n  review:\n"));
  const step = (text, name) => text.split(/\n      - name: /).find((s) => s.startsWith(`${name}\n`));
  assert.match(workflow, /\n      compare-with-base:\n\s+description: [^\n]+\n\s+type: boolean\n\s+default: false\n/);
  assert.match(base, /\n    if: github\.event_name == 'pull_request' && inputs\.compare-with-base\n/);
  assert.match(base, /\n    permissions:\n      contents: read\n    steps:/);
  assert.doesNotMatch(base, /secrets\.|github\.token|GITHUB_TOKEN|cache/);
  // The pull request's files are only there until the merge base is known, and never where wolfproof runs.
  assert.match(step(base, "Check out the pull request's history, to find where it started"), /ref: \$\{\{ github\.event\.pull_request\.head\.sha \}\}\n\s+path: history\n/);
  assert.match(step(base, "Find the commit the pull request started from"), /merge-base "\$BASE_SHA" "\$HEAD_SHA"\)\n\s+rm -rf history\n/);
  assert.match(step(base, "Check out that commit"), /ref: \$\{\{ steps\.base\.outputs\.sha \}\}\n\s+fetch-depth: 0\n/);
  assert.equal((base.match(/uses: actions\/checkout@/g) || []).length, (base.match(/persist-credentials: false/g) || []).length);
  // The same wolfproof and the same scanners, with the same settings: none.
  const uses = (text) => text.match(/uses: tjwitko\/wolfproof[^\n]*(?:\n {8}with:[\s\S]*?(?=\n\n))?/g);
  assert.deepEqual(uses(base), uses(head));
  assert.equal(uses(base).length, 2);
  // The comparison stays out of the folder the model reads, and is only made when asked for.
  const sort = step(review, "Sort the findings by what the pull request touched");
  assert.match(sort, /COMPARE: \$\{\{ inputs\.compare-with-base \}\}/);
  assert.match(sort, /if \[ "\$COMPARE" = true \]; then\n\s+args\+=\(--added \.wolfproof-review-base\/added\.json\)\n\s+\[ -f \.wolfproof-review-base\/base-result\.json \] && args\+=\(--base-result \.wolfproof-review-base\/base-result\.json\)\n\s+fi/);
  assert.match(step(review, "Post the summary"), /\[ -f \.wolfproof-review-base\/added\.json \] && args\+=\(--added \.wolfproof-review-base\/added\.json\)/);
  assert.doesNotMatch(step(review, "Review"), /wolfproof-review-base/);
  assert.match(read("README.md"), /\| `compare-with-base` \| `false` \|/);
});
