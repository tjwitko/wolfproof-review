// /wolfproof-review --setup: install wolfproof at the tag this plugin pins, once per machine, so a
// local review has scanner findings in a project that does not install wolfproof itself. Run only when
// the user asks for it: it clones from GitHub and runs npm ci. It installs the commit the plugin pins,
// not whatever the tag points to now, and runs no install script: fetched code runs only when a review
// runs the gate.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

// Written last, so a folder that has it holds a finished install.
export const DONE = ".wolfproof-review-setup.json";

/** The tags under `root` with a finished install. */
export function installedTags(root) {
  try {
    return readdirSync(root).filter((t) => /^v\d+\.\d+\.\d+$/.test(t) && existsSync(path.join(root, t, DONE)));
  } catch {
    return [];
  }
}

function step(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) {
    const why = r.error ? r.error.code || r.error.message : `exit ${r.status}`;
    const tail = String(r.stderr || r.stdout || "").trim().split("\n").slice(-8).join("\n");
    throw new Error(`${cmd} ${args[0]} failed (${why})${tail ? `:\n${tail}` : ""}`);
  }
  return r.stdout;
}

/** The @tjwitko packages (wolfproof's four guards) a package-lock installs: name, version and commit. */
export function guardPackages(lockText) {
  const lock = JSON.parse(lockText);
  return Object.entries(lock.packages || {})
    .filter(([k, v]) => k.startsWith("node_modules/@tjwitko/") && !v.dev)
    .map(([k, v]) => ({ name: k.slice("node_modules/".length), version: v.version, commit: /#([0-9a-f]{40})$/.exec(v.resolved || "")?.[1] || null }));
}

function finished(dir) {
  try {
    return JSON.parse(readFileSync(path.join(dir, DONE), "utf8"));
  } catch {
    return null;
  }
}

/**
 * Install wolfproof `tag` from `url` into `root`/`tag`: a shallow clone of the tag, which must be at
 * `commit`, then npm ci without dev dependencies or install scripts. It is built in a temporary folder
 * beside the final one and moved into place only when it is finished, so an interrupted or refused
 * setup leaves nothing a review would run.
 * @returns {{dir: string, fresh: boolean, commit: string, packages: Array<{name, version, commit}>}}
 */
export function installWolfproof({ root, tag, commit, url, git = "git", npm = "npm" }) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error(`not a release tag: ${tag}`);
  if (!/^[0-9a-f]{40}$/.test(commit || "")) throw new Error(`not a full commit id: ${commit}`);
  const dir = path.join(root, tag);
  const done = finished(dir);
  if (done?.commit === commit) return { dir, fresh: false, commit, packages: done.packages || [] };
  mkdirSync(root, { recursive: true });
  const tmp = path.join(root, `.${tag}.partial-${randomBytes(4).toString("hex")}`);
  try {
    step(git, ["clone", "--quiet", "--depth", "1", "--branch", tag, "-c", "advice.detachedHead=false", url, tmp], root);
    // A tag can be moved; the commit is what the plugin was released with.
    const head = step(git, ["rev-parse", "HEAD"], tmp).trim();
    if (head !== commit) throw new Error(`the tag ${tag} at ${url} points to ${head}, not ${commit}, the commit this plugin pins; refusing to install it`);
    const version = JSON.parse(readFileSync(path.join(tmp, "package.json"), "utf8")).version;
    if (`v${version}` !== tag) throw new Error(`the tag ${tag} at ${url} is wolfproof ${version}, not ${tag.slice(1)}`);
    if (!existsSync(path.join(tmp, "bin", "validate.mjs"))) throw new Error(`the tag ${tag} at ${url} has no bin/validate.mjs`);
    step(npm, ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], tmp);
    const packages = guardPackages(readFileSync(path.join(tmp, "package-lock.json"), "utf8"));
    writeFileSync(path.join(tmp, DONE), JSON.stringify({ tag, url, commit, packages }) + "\n");
    rmSync(dir, { recursive: true, force: true }); // an unfinished one, or one of another commit
    renameSync(tmp, dir);
    return { dir, fresh: true, commit, packages };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** The tools `wolfproof --version` lists under "tools on PATH" as not found. */
export function missingTools(versionText) {
  const lines = String(versionText).split("\n");
  const at = lines.findIndex((l) => l.trim() === "tools on PATH");
  if (at < 0) return [];
  return lines
    .slice(at + 1)
    .map((l) => /^\s+(\S+)\s+not found\s*$/.exec(l))
    .filter(Boolean)
    .map((m) => m[1]);
}
