#!/usr/bin/env node
/**
 * Build-time version info: package version, commit SHA, branch and build time.
 *
 *   node scripts/build-info.mjs               # write server/src/build-info.generated.json (git-ignored)
 *   node scripts/build-info.mjs --if-missing  # only when the file does not exist yet (typecheck / tests / postinstall)
 *
 * The JSON is imported by server/src/build-info.ts (so every server bundle carries it: our esbuild bundles, Netlify's
 * and wrangler's own bundling at deploy time, and the tsx dev server) and by web/vite.config.ts (Vite `define`), so the
 * web bundle and the API of one build always report the same commit.
 *
 * Commit source order: EDGEMIND_COMMIT → Netlify COMMIT_REF → Vercel VERCEL_GIT_COMMIT_SHA → Cloudflare Pages
 * CF_PAGES_COMMIT_SHA → `git rev-parse HEAD` → null (the UI shows "unknown").
 * Branch: EDGEMIND_BRANCH → Netlify BRANCH / HEAD → VERCEL_GIT_COMMIT_REF → CF_PAGES_BRANCH → `git rev-parse --abbrev-ref HEAD`.
 * Never fails the build: a missing git or package.json only leaves fields null.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const OUT_FILE = fileURLToPath(new URL("../server/src/build-info.generated.json", import.meta.url));

export const COMMIT_ENV = ["EDGEMIND_COMMIT", "COMMIT_REF", "VERCEL_GIT_COMMIT_SHA", "CF_PAGES_COMMIT_SHA"];
export const BRANCH_ENV = ["EDGEMIND_BRANCH", "BRANCH", "HEAD", "VERCEL_GIT_COMMIT_REF", "CF_PAGES_BRANCH"];

const SHA = /^[0-9a-f]{7,40}$/i;

/** A commit SHA (7–40 hex chars, lower-cased) or null. */
export function normalizeCommit(v) {
  const s = typeof v === "string" ? v.trim() : "";
  return SHA.test(s) ? s.toLowerCase() : null;
}

/** A branch name (trimmed, ≤ 200 chars, no whitespace / control chars, not the detached "HEAD") or null. */
export function normalizeBranch(v) {
  const s = typeof v === "string" ? v.trim().replace(/^refs\/heads\//, "") : "";
  if (!s || s === "HEAD" || s.length > 200 || /[\s\u0000-\u001f\u007f]/.test(s)) return null;
  return s;
}

/** Default git runner: null when git is missing, the directory is not a checkout, or the command fails. */
export function runGit(args, cwd = ROOT) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Pure resolver (unit-tested): `env` is the process env, `git(args)` returns stdout or null, `now` a Date,
 * `version` the root package.json version.
 * @returns {{ version: string, commit: string | null, commitShort: string | null, branch: string | null, builtAt: string }}
 */
export function resolveBuildInfo({ env = {}, git = () => null, now = new Date(), version = "0.0.0" } = {}) {
  let commit = null;
  for (const k of COMMIT_ENV) {
    commit = normalizeCommit(env[k]);
    if (commit) break;
  }
  let fromGit = false;
  if (!commit) {
    commit = normalizeCommit(git(["rev-parse", "HEAD"]));
    fromGit = !!commit;
  }
  let branch = null;
  for (const k of BRANCH_ENV) {
    branch = normalizeBranch(env[k]);
    if (branch) break;
  }
  // the checkout's branch only describes a commit that came from the same checkout
  if (!branch && fromGit) branch = normalizeBranch(git(["rev-parse", "--abbrev-ref", "HEAD"]));
  return {
    version: typeof version === "string" && version.trim() ? version.trim() : "0.0.0",
    commit,
    commitShort: commit ? commit.slice(0, 7) : null,
    branch,
    builtAt: now.toISOString(),
  };
}

export function readPackageVersion(root = ROOT) {
  try {
    return JSON.parse(readFileSync(`${root}/package.json`, "utf8")).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** Resolve from the real environment and write OUT_FILE. Returns the info. */
export function writeBuildInfo({ env = process.env, file = OUT_FILE } = {}) {
  const info = resolveBuildInfo({ env, git: (a) => runGit(a), now: new Date(), version: readPackageVersion() });
  writeFileSync(file, JSON.stringify(info, null, 2) + "\n");
  return info;
}

/** Reads OUT_FILE, or null when it is missing / unreadable. */
export function readBuildInfo(file = OUT_FILE) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    if (process.argv.includes("--if-missing") && existsSync(OUT_FILE)) process.exit(0);
    const i = writeBuildInfo();
    console.log(`build info: v${i.version} ${i.commitShort ?? "unknown commit"}${i.branch ? ` (${i.branch})` : ""} built ${i.builtAt}`);
  } catch (e) {
    // never break an install / build over version info
    console.warn(`build info: could not write ${OUT_FILE}: ${e?.message ?? e}`);
  }
}
