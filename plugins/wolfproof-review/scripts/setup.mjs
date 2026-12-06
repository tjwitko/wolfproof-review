// /wolfproof-review --setup: install wolfproof at the tag this plugin pins, once per machine, so a
// local review has scanner findings in a project that does not install wolfproof itself. Run only when
// the user asks for it: it clones from GitHub and runs npm ci.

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

/**
 * Install wolfproof `tag` from `url` into `root`/`tag`: a shallow clone of the tag, then npm ci without
 * dev dependencies. It is built in a temporary folder beside the final one and moved into place only
 * when it is finished, so an interrupted setup leaves nothing a review would run.
 * @returns {{dir: string, fresh: boolean, commit: string}}
 */
export function installWolfproof({ root, tag, url, git = "git", npm = "npm" }) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error(`not a release tag: ${tag}`);
  const dir = path.join(root, tag);
  if (existsSync(path.join(dir, DONE))) {
    return { dir, fresh: false, commit: JSON.parse(readFileSync(path.join(dir, DONE), "utf8")).commit };
  }
  mkdirSync(root, { recursive: true });
  const tmp = path.join(root, `.${tag}.partial-${randomBytes(4).toString("hex")}`);
  try {
    step(git, ["clone", "--quiet", "--depth", "1", "--branch", tag, "-c", "advice.detachedHead=false", url, tmp], root);
    const version = JSON.parse(readFileSync(path.join(tmp, "package.json"), "utf8")).version;
    if (`v${version}` !== tag) throw new Error(`the tag ${tag} at ${url} is wolfproof ${version}, not ${tag.slice(1)}`);
    if (!existsSync(path.join(tmp, "bin", "validate.mjs"))) throw new Error(`the tag ${tag} at ${url} has no bin/validate.mjs`);
    step(npm, ["ci", "--omit=dev", "--no-audit", "--no-fund"], tmp);
    const commit = step(git, ["rev-parse", "HEAD"], tmp).trim();
    writeFileSync(path.join(tmp, DONE), JSON.stringify({ tag, url, commit }) + "\n");
    rmSync(dir, { recursive: true, force: true }); // an unfinished one, from before this guard existed
    renameSync(tmp, dir);
    return { dir, fresh: true, commit };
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
