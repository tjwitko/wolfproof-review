#!/usr/bin/env node
// wolfproof-review's command line, used by the GitHub workflow and the local /wolfproof-review command.
//
//   review.mjs sort     --result F --diff F --files F --out F [--root DIR] [--ignore GLOBS] [--meta F]
//                       [--added F [--base-result F]]
//   review.mjs prompt   --agent F --sorted F --diff F --code-dir D --rulebook F --max-comments N
//                       [--existing F] [--mode ci|local] (--out F | --github-output NAME)
//   review.mjs existing --out F                          (GITHUB_TOKEN, GITHUB_REPOSITORY, PR_NUMBER)
//   review.mjs run      --provider P [--model M] [--base-url U] --prompt F --code-dir D --input-dir D
//                       --rulebook-dir D --diff F --max-comments N --head SHA --out F [--max-turns N] [--minutes N]
//                                                    (REVIEW_API_KEY, and the same variables as existing)
//   review.mjs check    --diff F --since ISO --out F     (the same variables)
//   review.mjs summary  --sorted F [--status STATUS] [--run F] [--check F] [--note TEXT] [--on-unfinished warn|fail] [--post]
//                       [--added F]
//                       [--skills-plan F [--skills F] [--skills-posted F] [--skills-status STATUS]]
//   review.mjs skills-plan --diff F --files F --out F [--ignore GLOBS]
//   review.mjs skills-scan --plan F --out F (--status no-key|fork|provider | --repo D --skillspector BIN
//                       [--provider P] [--base-url U] [--model M] [--minutes N] [--reports DIR])    (REVIEW_API_KEY)
//   review.mjs skills-post --skills F --diff F --head SHA --out F     (the same variables as existing)
//   review.mjs outcome  --plan STATUS [--run F] [--on-unfinished warn|fail]      (GITHUB_OUTPUT, when set)
//   review.mjs local    [base] [--no-scan] [--trust] (wolfproof: node_modules/wolfproof, else WOLFPROOF_BIN,
//                                                    else the copy setup installed; without --trust, only in a
//                                                    repository with a commit by your git user.email)
//   review.mjs setup                                 (or local --setup: install the pinned wolfproof once per machine)
//
// Exit 0, or 2 on a usage error. A GitHub call that fails is reported and, for `summary --post`,
// does not fail the step: the job summary still carries the text. `run` exits 1 when the review did
// not finish, and so does `outcome` when --on-unfinished is fail.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { sortFindings, auditFindings, renderSummary, buildPrompt, buildAuditPrompt, offDiff, parseDiff, changedFromPatches, diffDisagreement, localDirName, STAMP, wolfproofCommand, reviewOutcome, finalStatus, setupRoot, scanTimeout, scanNote, ownRepository, heldNote, ignoredBy } from "./lib.mjs";
import { compare } from "./added.mjs";
import { SKILLSPECTOR, SKILLS_MEASURED, planUnits, changedPaths, stageUnit, readReport, headIn, inlineFindings, commentBody, fingerprint, renderSkills, validResult } from "./skills.mjs";
import { installWolfproof, installedTags, missingTools } from "./setup.mjs";
import { botReviewComments, postInlineComment, pullFiles, findSummary, upsertSummary } from "./github.mjs";
import { makeTools, runReview, logSafe } from "./agent.mjs";
import { adapter } from "./providers.mjs";
import { relayTarget, relayNotChecked, startRelay } from "./skills-relay.mjs";

const PLUGIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LARGE_CHANGE = 1500;
// Files in a repository past which the auditor is told where to start.
const LARGE_REPO = 400;

function opts(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) o._.push(a);
    else if (a.includes("=")) o[a.slice(2, a.indexOf("="))] = a.slice(a.indexOf("=") + 1);
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) o[a.slice(2)] = argv[++i];
    else o[a.slice(2)] = true;
  }
  return o;
}

function need(o, ...names) {
  const missing = names.filter((n) => o[n] === undefined || o[n] === true);
  if (missing.length) {
    console.error(`wolfproof-review: missing ${missing.map((n) => `--${n}`).join(", ")}`);
    process.exit(2);
  }
}

const readJson = (f) => {
  try {
    return JSON.parse(readFileSync(f, "utf8"));
  } catch {
    return null;
  }
};
const readText = (f) => (f && existsSync(f) ? readFileSync(f, "utf8") : "");
const lines = (s) => String(s).split("\n").map((l) => l.trim()).filter(Boolean);
// git ls-files -z's output: names as they are, each ended by a NUL, so a space, a quote or a newline
// can be part of one. A list with no NUL in it is one name per line. Never trimmed.
const pathLines = (s) => String(s).split(String(s).includes("\0") ? "\0" : "\n").filter(Boolean);

function sort(o) {
  need(o, "diff", "files", "out");
  const result = o.result ? readJson(o.result) : null;
  const diff = readText(o.diff);
  const ignore = typeof o.ignore === "string" ? lines(o.ignore.replace(/,/g, "\n")) : [];
  const sorted = sortFindings({
    result,
    diff,
    files: pathLines(readText(o.files)),
    root: o.root || "",
    ignore,
    meta: o.meta ? readJson(o.meta) || {} : {},
  });
  writeFileSync(o.out, JSON.stringify(sorted, null, 2));
  const c = sorted.counts;
  console.log(`sorted: ${c["changed-line"]} on changed lines, ${c["changed-file"]} in changed files, ${c.elsewhere} elsewhere${c.ignored ? `, ${c.ignored} ignored` : ""}`);
  if (typeof o.added !== "string") return;
  // In a file of its own: sorted.json is what the model reads, and it stays what it is without a comparison.
  let compared;
  try {
    const base = typeof o["base-result"] === "string" ? readJson(o["base-result"]) : null;
    compared = compare({ head: result, base, diff, sorted, ignore });
  } catch (err) {
    console.error(`wolfproof-review: the comparison with the base failed (${logSafe(err.message)})`);
    compared = { status: "not-compared", why: "the comparison failed" };
  }
  writeFileSync(o.added, JSON.stringify(compared, null, 2));
  const n = (state) => (compared.entries || []).filter((e) => e.state === state).reduce((k, e) => k + e.count, 0);
  console.log(compared.status === "compared" ? `compared with the base: ${n("added")} added, ${n("worse")} blocking now, ${n("lighter")} not blocking any more, ${n("before")} there before, ${n("unknown")} not compared` : `not compared with the base: ${logSafe(compared.why)}`);
}

function prompt(o) {
  need(o, "agent", "sorted", "diff", "code-dir", "rulebook", "max-comments");
  const sorted = readJson(o.sorted) || { change: { lines: 0 } };
  const text = buildPrompt(readFileSync(o.agent, "utf8"), {
    mode: o.mode === "local" ? "local" : "ci",
    codeDir: o["code-dir"],
    diffPath: o.diff,
    sortedPath: o.sorted,
    rulebookPath: o.rulebook,
    existingPath: o.existing || null,
    maxComments: Number(o["max-comments"]),
    changedLines: sorted.change?.lines || 0,
    largeChange: LARGE_CHANGE,
  });
  if (o.out) writeFileSync(o.out, text);
  if (o["github-output"]) {
    const delimiter = `EOF_${randomBytes(12).toString("hex")}`;
    appendFileSync(process.env.GITHUB_OUTPUT, `${o["github-output"]}<<${delimiter}\n${text}\n${delimiter}\n`);
  }
}

async function existing(o) {
  need(o, "out");
  let list = [];
  try {
    list = (await botReviewComments()).map((c) => ({ path: c.path, line: c.line ?? c.original_line, body: String(c.body || "").slice(0, 400) }));
  } catch (err) {
    console.error(`wolfproof-review: could not list earlier comments (${err.message}); continuing without them`);
  }
  writeFileSync(o.out, JSON.stringify(list, null, 2));
  console.log(`${list.length} earlier inline comment(s)`);
}

// The model's review: plain API calls to the chosen provider, with only agent.mjs's four tools. The
// key is read here and goes nowhere but the provider's request headers.
async function review(o) {
  need(o, "provider", "prompt", "code-dir", "input-dir", "rulebook-dir", "diff", "max-comments", "head", "out");
  let out;
  try {
    const a = adapter({
      provider: o.provider,
      apiKey: process.env.REVIEW_API_KEY,
      model: typeof o.model === "string" ? o.model : undefined,
      baseUrl: typeof o["base-url"] === "string" ? o["base-url"] : undefined,
    });
    const dirs = [o["code-dir"], o["input-dir"], o["rulebook-dir"]];
    const tools = makeTools({
      cwd: process.cwd(),
      roots: dirs.map((d) => ({ name: d, dir: d })),
      codeRoot: o["code-dir"],
      changed: parseDiff(readText(o.diff)),
      maxComments: Number(o["max-comments"]),
      // The head commit from the workflow's event, not from the scan's files, which the pull request's
      // code could have written.
      post: (c) => postInlineComment({ ...c, commitId: o.head }),
    });
    out = await runReview({
      adapter: a,
      prompt: readText(o.prompt),
      tools,
      maxTurns: Number(o["max-turns"]) || 60,
      maxInputTokens: inputBudget(o["max-input-tokens"]),
      deadline: Date.now() + (Number(o.minutes) || 20) * 60 * 1000,
    });
  } catch (err) {
    out = { status: "failed", provider: o.provider, model: typeof o.model === "string" ? o.model : null, turns: 0, calls: [], usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, posted: 0, stopped: null, error: logSafe(err.message) };
  }
  writeFileSync(o.out, JSON.stringify(out, null, 2));
  const u = out.usage;
  console.log(
    `review: ${out.status} with ${out.provider} ${out.model || ""}, ${out.turns} turn(s), ${out.posted} comment(s), ` +
      `${u.input + u.cacheRead + u.cacheWrite} input tokens (${u.input} uncached, ${u.cacheRead} read from the cache, ${u.cacheWrite} written to it) and ${u.output} output tokens`
  );
  if (out.rejected && (out.rejected.offDiff || out.rejected.overLimit || out.rejected.badPath)) {
    console.log(`refused: ${out.rejected.offDiff} off the diff, ${out.rejected.overLimit} over the limit, ${out.rejected.badPath} outside the readable folders`);
  }
  if (out.error) {
    console.log(`::warning::wolfproof-review: the review did not finish: ${out.error}`);
    process.exitCode = 1;
  }
}

/** The run's input-token budget: the --max-input-tokens given, else the default. */
const DEFAULT_MAX_INPUT_TOKENS = 1000000;
function inputBudget(v) {
  if (v === undefined || v === true) return DEFAULT_MAX_INPUT_TOKENS;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new Error(`max-input-tokens is a whole number of at least 1, not "${String(v).slice(0, 40)}"`);
  return n;
}

// After the review: where did its comments land? Checked against GitHub's own diff of the pull request
// (its patches), not this job's diff, so a fault in the diff or its parser that let a comment through
// the comment tool shows up here instead of being passed again by the same code.
async function check(o) {
  need(o, "diff", "since", "out");
  const since = Date.parse(o.since);
  let result = { posted: 0, offDiff: [], unchecked: [], disagree: [], error: null };
  try {
    const mine = (await botReviewComments()).filter((c) => Date.parse(c.created_at) >= since);
    const { changed, unknown } = changedFromPatches(await pullFiles());
    const checkable = mine.filter((c) => !unknown.has(c.path));
    result = {
      posted: mine.length,
      offDiff: offDiff(checkable, changed),
      unchecked: mine.filter((c) => unknown.has(c.path)).map((c) => ({ path: c.path, line: c.line ?? c.original_line ?? null })),
      // Where this job's diff and GitHub's disagree, for the log: a parser fault, or a diff the
      // two computed differently.
      disagree: diffDisagreement(parseDiff(readText(o.diff)), changed, unknown),
      error: null,
    };
  } catch (err) {
    result.error = err.message;
  }
  writeFileSync(o.out, JSON.stringify(result, null, 2));
  console.log(`${result.posted} comment(s) this run, ${result.offDiff.length} off the diff${result.error ? ` (error: ${result.error})` : ""}`);
  for (const x of result.offDiff) console.log(`::warning::wolfproof-review commented off the diff at ${logSafe(x.path)}:${x.line}`);
  if (result.unchecked.length) console.log(`${result.unchecked.length} comment(s) on files GitHub shows no patch for, so not checked`);
  if (result.disagree.length) {
    console.log(`::notice::this job's diff and GitHub's disagree on ${result.disagree.length} file(s): ${result.disagree.slice(0, 10).map(logSafe).join(", ")}`);
  }
}

/** What the caller asked for when a review that was due does not finish: "warn" (the default) or "fail". */
function unfinishedMode(v) {
  if (v === undefined || v === true || v === "") return "warn";
  if (v !== "warn" && v !== "fail") {
    console.error(`wolfproof-review: on-unfinished is warn or fail, not "${logSafe(String(v).slice(0, 40))}"`);
    process.exit(2);
  }
  return v;
}

/**
 * Whether the review finished, for the job and its caller: `finished` and `outcome` as step outputs,
 * and with --on-unfinished fail a failed step when a review that was due did not finish. The job
 * otherwise ends green whatever happened, which is how three unfinished reviews of one pull request
 * went unread.
 */
function outcome(o) {
  const mode = unfinishedMode(o["on-unfinished"]);
  const ran = typeof o.run === "string" ? readJson(o.run) : null;
  const status = finalStatus(typeof o.plan === "string" ? o.plan : "", ran);
  const result = reviewOutcome(status);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `finished=${result === "finished"}\noutcome=${result}\n`);
  console.log(`review: ${result} (${status})`);
  if (result !== "unfinished" || mode !== "fail") return;
  const why = status === "no-scan" ? "the scan job left nothing to review" : ran?.error ? logSafe(String(ran.error).split("\n")[0].slice(0, 300)) : "the review step left no result";
  console.log(`::error::wolfproof-review: the review did not finish: ${why}. This job fails because on-unfinished is fail.`);
  process.exitCode = 1;
}

async function summary(o) {
  need(o, "sorted");
  const sorted = readJson(o.sorted) || { meta: {}, scan: { ran: false }, change: { files: 0, lines: 0 }, findings: [], counts: {} };
  const checked = o.check ? readJson(o.check) : null;
  const ran = o.run ? readJson(o.run) : null;
  const status = ran?.status || (typeof o.status === "string" ? o.status : "not-run");
  const shown = {
    status,
    model: ran?.model || undefined,
    posted: checked?.posted ?? ran?.posted,
    offDiff: checked?.offDiff,
    note: ran?.error || (typeof o.note === "string" ? o.note : undefined),
    stopped: ran?.stopped || undefined,
    maxInputTokens: ran?.maxInputTokens ?? undefined,
    onUnfinished: unfinishedMode(o["on-unfinished"]),
  };
  let previous = "";
  // Only for the comparison with an earlier review. Without it the summary says nothing of one.
  if (o.post) previous = await findSummary().then((c) => c?.body || "", () => "");
  const body = renderSummary(sorted, { review: shown, skills: skillsSection(o), previous, compared: typeof o.added === "string" ? readJson(o.added) : null });
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, body.replace(/^<!--.*-->\n/, "") + "\n");
  else process.stdout.write(body + "\n");
  if (o.post) {
    try {
      await upsertSummary(body);
      console.log("summary comment posted");
    } catch (err) {
      // A fork's pull request has a read-only token: the job summary is all it gets.
      console.log(`::notice::wolfproof-review could not post the summary comment (${err.status || ""} ${err.message.split(":")[0]}); it is in the job summary`);
    }
  }
}

// ---- Agent files, with SkillSpector -------------------------------------------------------------

function skillsPlan(o) {
  need(o, "diff", "files", "out");
  const diffText = readText(o.diff);
  const ignore = typeof o.ignore === "string" ? ignoredBy(lines(o.ignore.replace(/,/g, "\n"))) : () => false;
  const plan = planUnits({ changed: changedPaths(diffText, parseDiff(diffText)), files: pathLines(readText(o.files)), ignore });
  writeFileSync(o.out, JSON.stringify(plan, null, 2) + "\n");
  console.log(`agent-file directories to scan: ${plan.units.length}${plan.over.length ? ` (and ${plan.over.length} over the limit)` : ""}`);
  for (const u of plan.units) console.log(`  ${u.kind} ${logSafe(u.root || ".")}`);
}

// SkillSpector is given what it needs and nothing else: not the GitHub token, not the runner's
// environment. With the anthropic provider and no base-url it gets the key as ANTHROPIC_API_KEY and
// calls Anthropic's own API. Otherwise it is pointed at the relay (skills-relay.mjs) with the relay's
// placeholder key, and the relay holds the real one: anthropic with a base-url as ANTHROPIC_BASE_URL,
// openai as SkillSpector's openai_compatible provider.
function skillspectorEnv(env, { provider, model, relay }) {
  const out = {};
  for (const k of ["PATH", "HOME", "USER", "LOGNAME", "LANG", "TMPDIR"]) if (env[k]) out[k] = env[k];
  out.SKILLSPECTOR_MODEL = model;
  if (provider === "openai") {
    out.SKILLSPECTOR_PROVIDER = "openai_compatible";
    out.SKILLSPECTOR_COMPAT_BASE_URL = relay.url;
    out.SKILLSPECTOR_COMPAT_API_KEY = relay.token;
    // SkillSpector sends up to 10 model calls at once by default, which an OpenAI-compatible
    // provider's rate limit answers with 429s until calls fail. Two at a time, set here, never
    // taken from the runner.
    out.SKILLSPECTOR_MAX_LLM_CONCURRENCY = "2";
  } else {
    out.SKILLSPECTOR_PROVIDER = "anthropic";
    if (relay) {
      out.ANTHROPIC_BASE_URL = relay.url;
      out.ANTHROPIC_API_KEY = relay.token;
    } else if (env.REVIEW_API_KEY) out.ANTHROPIC_API_KEY = env.REVIEW_API_KEY;
  }
  return out;
}

/** SkillSpector, run to its end or to the deadline. spawnSync would stop the relay answering it. */
function runScan(bin, args, { env, timeout }) {
  return new Promise((resolve) => {
    let stderr = "";
    let timedOut = false;
    let child;
    try {
      child = spawn(bin, args, { env, stdio: ["ignore", "ignore", "pipe"] });
    } catch (err) {
      return resolve({ status: null, stderr, error: err });
    }
    child.stderr.on("data", (c) => {
      stderr = (stderr + c).slice(-64 * 1024);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, Math.max(1, timeout));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ status: null, stderr, error: err });
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stderr, error: timedOut ? { code: "ETIMEDOUT" } : undefined });
    });
  });
}

async function skillsScan(o) {
  need(o, "plan", "out");
  const plan = readJson(o.plan) || { units: [], over: [] };
  const provider = typeof o.provider === "string" && o.provider ? o.provider : "anthropic";
  const baseUrl = typeof o["base-url"] === "string" ? o["base-url"] : "";
  const model = (typeof o.model === "string" && o.model) || (provider === "anthropic" ? SKILLS_MEASURED.model : "");
  const base = { tool: "skillspector", version: SKILLSPECTOR.version, commit: SKILLSPECTOR.commit };
  if (typeof o.status === "string" && o.status !== "run") {
    writeFileSync(o.out, JSON.stringify({ ...base, status: o.status, units: [] }, null, 2) + "\n");
    console.log(`agent files not scanned: ${o.status}`);
    return;
  }
  need(o, "repo", "skillspector");
  const measured = provider === SKILLS_MEASURED.provider && !baseUrl && model === SKILLS_MEASURED.model;
  const ran = { ...base, status: "ran", provider, model, gateway: Boolean(baseUrl), measured };
  // A setup the scan cannot run with is said on every directory, as a check that did not complete.
  let setupError = "";
  if (provider !== "anthropic" && provider !== "openai") setupError = `the skills check runs with the anthropic or openai provider, not "${provider}"`;
  else if (!model) setupError = `the ${provider} provider needs a model`;
  else if (provider === "openai" || baseUrl) {
    setupError = relayTarget(provider, baseUrl).error || (process.env.REVIEW_API_KEY ? "" : "the skills job has no API key");
  }
  let relay = null;
  if (!setupError && (provider === "openai" || baseUrl)) {
    try {
      relay = await startRelay({ provider, baseUrl, apiKey: process.env.REVIEW_API_KEY });
    } catch (err) {
      setupError = `the relay to the model endpoint could not start (${err.code || err.message})`;
    }
  }
  const env = setupError ? null : skillspectorEnv(process.env, { provider, model, relay });
  const deadline = Date.now() + Number(o.minutes || 25) * 60 * 1000;
  const work = mkdtempSync(path.join(os.tmpdir(), "wolfproof-skills-"));
  const units = [];
  try {
    for (const [n, unit] of plan.units.entries()) {
      const staged = path.join(work, `unit-${n}`, "skill");
      const report = path.join(work, `unit-${n}.json`);
      let st;
      let error = setupError;
      if (!error) {
        try {
          st = stageUnit(o.repo, unit, staged);
        } catch (err) {
          error = `the directory could not be copied for scanning (${err.code || err.message})`;
        }
      }
      const left = deadline - Date.now();
      let calls = [];
      if (error || st.tooLarge) {
        // nothing to run
      } else if (left <= 0) error = "the skills job ran out of time before this directory";
      else {
        const started = Date.now();
        relay?.take();
        const r = await runScan(o.skillspector, ["scan", staged, "--format", "json", "--output", report], { env, timeout: left });
        // What the relay saw: a call that ended without an answer is not checked, whatever the report says.
        if (relay) calls = relayNotChecked(relay.take());
        if (r.error?.code === "ETIMEDOUT") error = "SkillSpector did not finish in the time the skills job has";
        else if (r.error) error = `SkillSpector could not start (${r.error.code || r.error.message})`;
        else if (!existsSync(report)) {
          // The summary is public, and a traceback can quote the pull request's files: what
          // SkillSpector printed goes to this job's log only.
          error = `SkillSpector exited ${r.status} without a report; its output is in the skills job's log`;
          console.log(`    SkillSpector's last lines: ${logSafe(String(r.stderr || "").trim().split("\n").slice(-3).join(" "))}`);
        }
        console.log(`  ${unit.kind} ${logSafe(unit.root || ".")}: exit ${r.status ?? "-"} in ${Math.round((Date.now() - started) / 1000)} s`);
      }
      // SkillSpector's own reports, kept for a run by hand; the workflow does not ask for them.
      if (typeof o.reports === "string" && existsSync(report)) {
        mkdirSync(o.reports, { recursive: true });
        writeFileSync(path.join(o.reports, `${String(n).padStart(2, "0")}-${(unit.root || "root").replace(/[^A-Za-z0-9._-]+/g, "_")}.json`), readFileSync(report));
      }
      const result = readReport(error || st?.tooLarge ? null : readJson(report), { unit, staged: st, error, calls, head: (p) => headIn(staged, p) });
      units.push({ root: unit.root, kind: unit.kind, changed: unit.changed, ...result });
      console.log(`    ${result.status}: ${result.findings.length} finding(s) at HIGH or CRITICAL${result.notChecked.length ? `; not checked: ${logSafe(result.notChecked.join("; "))}` : ""}`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
    await relay?.close();
  }
  writeFileSync(o.out, JSON.stringify({ ...ran, units }, null, 2) + "\n");
}

async function skillsPost(o) {
  need(o, "skills", "diff", "head", "out");
  const result = validResult(readJson(o.skills));
  const posted = [];
  if (result?.status === "ran") {
    let existing = [];
    try {
      existing = (await botReviewComments()).map((c) => c.body || "");
    } catch (err) {
      console.log(`::warning::could not list earlier comments (${err.status || ""}); agent-file findings may repeat`);
    }
    for (const f of inlineFindings(result, parseDiff(readText(o.diff)), existing)) {
      try {
        await postInlineComment({ path: f.path, line: f.line, body: commentBody(f), commitId: o.head });
        posted.push(fingerprint(f));
      } catch (err) {
        console.log(`::warning::could not post an agent-file finding on ${logSafe(f.path)}:${f.line} (${err.status || err.message.split(":")[0]})`);
      }
    }
  }
  writeFileSync(o.out, JSON.stringify({ posted }) + "\n");
  console.log(`agent-file findings posted inline: ${posted.length}`);
}

/** The summary's agent-file section, from the review job's own plan and the skills job's result. */
function skillsSection(o) {
  const result = typeof o.skills === "string" ? validResult(readJson(o.skills)) : null;
  // Without a diff of its own (the scan left nothing), the review job takes the directories from the
  // skills job's result, so they are still accounted for.
  const own = typeof o["skills-plan"] === "string" ? readJson(o["skills-plan"]) : null;
  const plan = Array.isArray(own?.units) ? own : result ? { units: result.units.map((u) => ({ root: u.root, kind: u.kind })), over: [] } : null;
  if (!plan) return "";
  const posted = typeof o["skills-posted"] === "string" ? readJson(o["skills-posted"])?.posted || [] : [];
  const status = typeof o["skills-status"] === "string" && o["skills-status"] !== "run" ? o["skills-status"] : result && result.status !== "ran" ? result.status : undefined;
  return renderSkills(plan, result?.status === "ran" ? result : null, { status, inline: new Set(posted) });
}

// ---- Local use, from the /wolfproof-review command --------------------------------------------

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

// The working tree's diff against the merge base, with attributes from an empty tree as in CI, so a
// "-diff" or "binary" in .gitattributes still shows the lines. git before 2.40 has no --attr-source;
// there the diff runs without it, and says what that can hide.
function localDiff(cwd, mergeBase) {
  const args = ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "-U0", "-M", mergeBase];
  const noattr = git(["hash-object", "-t", "tree", "/dev/null"], cwd).trim();
  const r = spawnSync("git", [`--attr-source=${noattr}`, ...args], { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.status === 0) return r.stdout;
  if (/unknown option:? ['"]?--attr-source/i.test(r.stderr || "")) {
    console.log(
      "note: this git has no --attr-source (it came in git 2.40), so the diff follows .gitattributes: " +
        'a file marked "-diff" or "binary" shows no changed lines, and its findings are not on the change. Update git to review those lines.'
    );
    return git(args, cwd);
  }
  throw new Error(`git diff failed: ${String(r.error?.message || r.stderr || `exit ${r.status}`).trim().slice(0, 300)}`);
}

function defaultBase(cwd) {
  try {
    return git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], cwd).trim();
  } catch {
    for (const b of ["main", "master", "origin/main", "origin/master"]) {
      try {
        git(["rev-parse", "--verify", "--quiet", b], cwd);
        return b;
      } catch {
        /* next */
      }
    }
  }
  return null;
}

// The wolfproof release this plugin pins: the tag its rulebook copy comes from and the commit that tag
// pointed to, which the pin step moves together.
function pinnedWolfproof() {
  const src = readJson(path.join(PLUGIN, "rulebook", "SOURCE.json")) || {};
  if (!/^v\d+\.\d+\.\d+$/.test(src.tag || "") || !/^[0-9a-f]{40}$/.test(src.commit || "") || !/^[\w.-]+\/[\w.-]+$/.test(src.repository || "")) {
    throw new Error("rulebook/SOURCE.json does not name a wolfproof repository, release tag and commit");
  }
  return { tag: src.tag, commit: src.commit, url: `https://github.com/${src.repository}` };
}

function setup() {
  const { tag, commit, url } = pinnedWolfproof();
  const root = setupRoot(os.homedir());
  if (!installedTags(root).includes(tag)) console.log(`Installing wolfproof ${tag} from ${url} into ${path.join(root, tag)} ...`);
  let done;
  try {
    done = installWolfproof({ root, tag, commit, url });
  } catch (err) {
    console.error(`wolfproof-review: setup failed: ${err.message}`);
    process.exit(1);
  }
  console.log(done.fresh ? `Installed wolfproof ${tag} at ${done.dir}.` : `wolfproof ${tag} is already installed at ${done.dir}.`);
  // What runs when a review runs the gate: the commit checked against the plugin's pin, and the guard
  // packages at the commits wolfproof's package-lock names. No install script ran.
  console.log(`  ${"wolfproof".padEnd(30)} ${tag.slice(1)}  commit ${done.commit} (the commit this plugin pins)`);
  for (const p of done.packages) console.log(`  ${p.name.padEnd(30)} ${p.version}  commit ${p.commit || "(not a git dependency)"}`);
  // wolfproof's own report: its controls, and every scanner it may call, found or not.
  const r = spawnSync(process.execPath, [path.join(done.dir, "bin", "validate.mjs"), "--version"], { cwd: done.dir, encoding: "utf8" });
  if (r.status !== 0) {
    console.error(`wolfproof-review: the installed wolfproof did not start (exit ${r.status}): ${String(r.stderr).trim().slice(0, 500)}`);
    process.exit(1);
  }
  console.log(`\n${r.stdout.trimEnd()}`);
  const missing = missingTools(r.stdout);
  const requirements = `${url}/tree/${tag}#requirements`;
  if (missing.length) {
    console.log(
      `\nNot on PATH: ${missing.join(", ")}. A check that needs one is reported as could-not-run, never skipped.` +
        (missing.some((t) => ["gitleaks", "osv-scanner"].includes(t)) ? " Every project needs gitleaks and osv-scanner." : "") +
        ` Which a project needs, by language, and how to install them: ${requirements}`
    );
  } else console.log("\nEvery scanner wolfproof may call is on PATH.");
  const older = installedTags(root).filter((t) => t !== tag);
  if (older.length) console.log(`Earlier setups you can delete: ${older.map((t) => path.join(root, t)).join(", ")}`);
  console.log(
    "\nLocal reviews now run this copy in any project that has no node_modules/wolfproof of its own, unless WOLFPROOF_BIN is set."
  );
}

// Runs wolfproof on the whole repository, wherever it is found, and writes its result into the
// review's directory. Nothing found, or no result, leaves a note saying the review uses the rulebook alone.
// Runs wolfproof in a process group of its own, and at the limit stops the group: wolfproof, and the
// tests, builds and scanners it started. Stopping wolfproof alone left those running after the review
// had given up on them, on a large repository for as long as a test suite or a build takes. SIGTERM
// first, then SIGKILL for what is still there 5 seconds later. A process that makes its own session
// (a container's daemon) is outside the group, and outside this.
const KILL_GRACE_MS = 5000;
const MAX_RESULT_BYTES = 256 * 1024 * 1024;
function runGate(file, args, cwd, timeoutMs) {
  return new Promise((resolve) => {
    const group = process.platform !== "win32";
    let child;
    try {
      child = spawn(file, args, { cwd, detached: group, stdio: ["ignore", "pipe", "ignore"] });
    } catch (error) {
      return resolve({ status: null, stdout: "", error });
    }
    const stop = (signal) => {
      try {
        if (group) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        /* already gone */
      }
    };
    const chunks = [];
    let size = 0;
    let why = null;
    let grace = null;
    const end = (code) => {
      if (why) return;
      why = code;
      stop("SIGTERM");
      grace = setTimeout(() => stop("SIGKILL"), KILL_GRACE_MS);
    };
    const timer = setTimeout(() => end("ETIMEDOUT"), timeoutMs);
    // In a group of its own, wolfproof no longer gets the terminal's Ctrl-C, nor the signal that stops
    // the review in the background. So the review passes it on: the group is killed and the review exits
    // as that signal would have ended it. Any other exit while wolfproof runs kills the group too.
    const SIGNALS = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
    const onSignal = (signal) => {
      stop("SIGKILL");
      process.exit(SIGNALS[signal]);
    };
    const onExit = () => stop("SIGKILL");
    if (group) {
      for (const signal of Object.keys(SIGNALS)) process.on(signal, onSignal);
      process.on("exit", onExit);
    }
    child.stdout.on("data", (c) => {
      size += c.length;
      if (size > MAX_RESULT_BYTES) end("ENOBUFS");
      else chunks.push(c);
    });
    let settled = false;
    const settle = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      for (const signal of Object.keys(SIGNALS)) process.off(signal, onSignal);
      process.off("exit", onExit);
      // Whatever of the group outlived wolfproof's own exit goes with it.
      if (group && child.pid) stop("SIGKILL");
      resolve(r);
    };
    child.on("error", (error) => settle({ status: null, stdout: "", error }));
    child.on("close", (status, signal) => settle({ status, signal, stdout: Buffer.concat(chunks).toString("utf8"), error: why ? { code: why } : undefined }));
  });
}

async function scan(cwd, o, f) {
  // A relative WOLFPROOF_BIN is from the directory the review was started in, not the repository's top.
  const fsys = { exists: existsSync, isDir: (p) => statSync(p).isDirectory() };
  const root = setupRoot(os.homedir());
  const installed = { root, pinned: pinnedWolfproof().tag, installed: installedTags(root) };
  const gate = o["no-scan"] ? null : wolfproofCommand(cwd, process.env, fsys, process.execPath, process.cwd(), installed);
  if (gate?.warn) console.log(`note: ${gate.warn}`);
  if (!gate) return { result: null, note: "Scan skipped (--no-scan).", via: "" };
  if (gate.note) return { result: null, note: gate.note, via: "" };
  // Before anything of the repository's runs: its tests, its build, its own node_modules/wolfproof.
  if (o.trust === undefined) {
    const mine = ownRepository((args) => {
      const r = spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      return r.status === 0 ? r.stdout : null;
    });
    if (!mine.own) return { result: null, note: heldNote(mine.why), via: "" };
  }
  const limit = scanTimeout(process.env);
  if (limit.error) {
    console.error(`wolfproof-review: ${limit.error}`);
    process.exit(2);
  }
  // The gate runs the project's tests and builds, as it always does.
  const r = await runGate(gate.file, [...gate.args, ".", "--json"], cwd, limit.ms);
  // A result cut short is not a result, whatever it begins with.
  if (!r.error && r.stdout && r.stdout.trim().startsWith("{")) {
    writeFileSync(f("result.json"), r.stdout);
    return { result: f("result.json"), note: "", via: gate.via };
  }
  return { result: null, note: scanNote(r, gate.via, limit.ms), via: gate.via };
}

// /wolfproof-review --all: the whole repository at HEAD, uncommitted changes included, with every
// finding in scope and a report in place of line comments. It is not a review of a change, so it
// records nothing for the pull-request hook, and keeps its inputs apart from the review's.
async function audit(o, cwd) {
  if (typeof o.all === "string" || o._.length > 1) {
    console.error("wolfproof-review: --all audits the whole repository and takes no base branch");
    process.exit(2);
  }
  const dir = path.join(os.tmpdir(), `${localDirName(cwd)}-audit`);
  mkdirSync(dir, { recursive: true });
  const f = (n) => path.join(dir, n);
  const files = git(["ls-files", "-z"], cwd);
  writeFileSync(f("files.txt"), pathLines(files).join("\n") + "\n");
  const head = git(["rev-parse", "HEAD"], cwd).trim();
  const s = await scan(cwd, o, f);
  const findings = auditFindings({ result: s.result ? readJson(s.result) : null, files: pathLines(files), root: cwd, meta: { head, scanNote: s.note, mode: "audit" } });
  writeFileSync(f("findings.json"), JSON.stringify(findings, null, 2));
  const maxFindings = Number(o["max-findings"]) > 0 ? Number(o["max-findings"]) : 30;
  writeFileSync(
    f("prompt.md"),
    buildAuditPrompt(readFileSync(path.join(PLUGIN, "agents", "wolfproof-auditor.md"), "utf8"), {
      codeDir: cwd,
      head,
      filesPath: f("files.txt"),
      fileCount: findings.files,
      findingsPath: f("findings.json"),
      rulebookPath: path.join(PLUGIN, "rulebook", "checks.md"),
      maxFindings,
      scanNote: s.note,
      largeRepo: LARGE_REPO,
    })
  );
  if (s.via) console.log(`wolfproof: ${s.via}`);
  if (s.note) console.log(s.note);
  const c = findings.counts;
  if (findings.scan.ran) console.log(`findings: ${c.blocking} blocking, ${c.advisory} advisory${c.ignored ? `, ${c.ignored} ignored` : ""}`);
  console.log(`audit: the whole repository at ${head.slice(0, 7)} (${findings.files} files)`);
  console.log(`instructions: ${f("prompt.md")}`);
}

async function local(o) {
  if (o.setup !== undefined) return setup();
  // --trust takes no value: a word after it is the base branch, and --trust=<anything> is refused,
  // so that no value can be read as either trust or a base branch it was not meant as.
  if (process.argv.slice(2).some((a) => a.startsWith("--trust="))) {
    console.error("wolfproof-review: --trust takes no value");
    process.exit(2);
  }
  if (typeof o.trust === "string") o._.splice(1, 0, o.trust);
  const cwd = git(["rev-parse", "--show-toplevel"], process.cwd()).trim();
  if (o.all !== undefined) return audit(o, cwd);
  const base = o._[1] || defaultBase(cwd);
  if (!base) {
    console.error("wolfproof-review: no base branch given and none found (tried origin/HEAD, main, master)");
    process.exit(2);
  }
  const mergeBase = git(["merge-base", base, "HEAD"], cwd).trim();
  // The pull-request hook (pr-hook.mjs) reads meta.json here to tell whether HEAD has been reviewed.
  const dir = path.join(os.tmpdir(), localDirName(cwd));
  mkdirSync(dir, { recursive: true });
  const f = (n) => path.join(dir, n);

  // The working tree against the merge base: committed and uncommitted changes to tracked files.
  writeFileSync(f("diff.patch"), localDiff(cwd, mergeBase));
  writeFileSync(f("files.txt"), git(["ls-files", "-z"], cwd));

  const { result: resultFile, note: scanNote, via: scannedWith } = await scan(cwd, o, f);
  const head = git(["rev-parse", "HEAD"], cwd).trim();
  writeFileSync(f("meta.json"), JSON.stringify({ head, base, mergeBase, scanNote, mode: "local" }));
  // What the pull-request hook (pr-hook.mjs) checks: which commit was reviewed, against which base.
  // In the repository's own git directory, which the hook finds whatever temporary directory it sees.
  try {
    writeFileSync(path.join(git(["rev-parse", "--absolute-git-dir"], cwd).trim(), STAMP), JSON.stringify({ head, base }) + "\n");
  } catch (err) {
    console.log(`note: could not record this review for the pull-request hook (${err.code || err.message}).`);
  }
  sort({ result: resultFile, diff: f("diff.patch"), files: f("files.txt"), root: cwd, out: f("sorted.json"), meta: f("meta.json") });
  prompt({
    agent: path.join(PLUGIN, "agents", "wolfproof-reviewer.md"),
    sorted: f("sorted.json"),
    diff: f("diff.patch"),
    "code-dir": cwd,
    rulebook: path.join(PLUGIN, "rulebook", "checks.md"),
    "max-comments": o["max-comments"] || 15,
    mode: "local",
    out: f("prompt.md"),
  });
  if (scannedWith) console.log(`wolfproof: ${scannedWith}`);
  if (scanNote) console.log(scanNote);
  console.log(`base: ${base} (merge base ${mergeBase.slice(0, 7)})`);
  console.log(`instructions: ${f("prompt.md")}`);
}

const o = opts(process.argv.slice(2));
const commands = { sort, prompt, existing, run: review, check, summary, outcome, local, setup, "skills-plan": skillsPlan, "skills-scan": skillsScan, "skills-post": skillsPost };
const run = commands[o._[0]];
if (!run) {
  console.error(`usage: review.mjs <${Object.keys(commands).join("|")}> ...`);
  process.exit(2);
}
await run(o);
