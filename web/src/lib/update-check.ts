/**
 * "Is this deployment the latest?" — pure logic, no React (unit-tested in update-check.test.ts).
 *
 * The browser asks the public GitHub API (unauthenticated, 60 requests/hour per IP) for the newest commit of the
 * configured update source, then the compare API for how far the deployed commit is from it. Results are cached in
 * localStorage for 6 hours (failures for 1 hour, so a rate limit is not hammered); failures stay silent.
 */
import type { BuildInfo, UpdateSourceDTO } from "@edgemind/shared";

export const GITHUB_API = "https://api.github.com";
export const UPDATE_CACHE_KEY = "em:updateCheck";
export const UPDATE_CACHE_MS = 6 * 60 * 60_000;
export const UPDATE_ERROR_CACHE_MS = 60 * 60_000;

export type UpdateState =
  | "disabled" // no update source configured
  | "unknown" // this build has no commit, nothing to compare
  | "upToDate"
  | "behind" // upstream has newer commits (behindBy)
  | "ahead" // this deployment has commits upstream doesn't (a fork) (aheadBy)
  | "diverged" // both (aheadBy + behindBy)
  | "different" // differs from the latest, relation unknown (compare failed, e.g. the commit isn't in that repo)
  | "error"; // GitHub unreachable / rate-limited: the UI says nothing

export interface UpdateResult {
  state: UpdateState;
  repo: string;
  branch: string;
  deployed: string | null;
  latest?: { sha: string; date: string | null; url: string };
  behindBy?: number;
  aheadBy?: number;
  /** Where "N commits behind" links to (GitHub compare view), else the latest commit. */
  url?: string;
  checkedAt: string;
}

type Storage = Pick<globalThis.Storage, "getItem" | "setItem">;

export interface CheckOptions {
  source: UpdateSourceDTO | null;
  deployed: string | null;
  fetch?: typeof fetch;
  storage?: Storage | null;
  now?: () => number;
  /** Skip the cache ("Check now"). */
  force?: boolean;
}

export const commitUrl = (repo: string, sha: string) => `https://github.com/${repo}/commit/${sha}`;
export const compareUrl = (repo: string, base: string, head: string) => `https://github.com/${repo}/compare/${base}...${head}`;

/** Same commit, allowing either side to be a short SHA. */
export function sameCommit(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x.length >= 7 && y.length >= 7 && (x.startsWith(y) || y.startsWith(x));
}

/**
 * The page's own build vs the API's: true only when both commits are known and differ (a cached old frontend after a
 * deploy). Unknown commits never raise the notice.
 */
export function isPageOutdated(bundle: BuildInfo | null | undefined, server: BuildInfo | null | undefined): boolean {
  if (!bundle?.commit || !server?.commit) return false;
  return !sameCommit(bundle.commit, server.commit);
}

/** GitHub compare `base...head` with base = deployed, head = latest ⇒ our state. */
export function interpretCompare(c: { status?: string; ahead_by?: number; behind_by?: number }): Pick<UpdateResult, "state" | "behindBy" | "aheadBy"> {
  const behindBy = Number(c.ahead_by) || 0; // head (latest) is ahead of base (deployed) by this many
  const aheadBy = Number(c.behind_by) || 0; // head is missing this many of base's commits
  switch (c.status) {
    case "identical":
      return { state: "upToDate" };
    case "ahead":
      return { state: "behind", behindBy };
    case "behind":
      return { state: "ahead", aheadBy };
    case "diverged":
      return { state: "diverged", behindBy, aheadBy };
    default:
      return { state: "different" };
  }
}

function readCache(storage: Storage | null | undefined, key: string, now: number): UpdateResult | null {
  try {
    const raw = storage?.getItem(UPDATE_CACHE_KEY);
    if (!raw) return null;
    const c = JSON.parse(raw) as { key: string; at: number; result: UpdateResult };
    if (c.key !== key) return null;
    const ttl = c.result.state === "error" ? UPDATE_ERROR_CACHE_MS : UPDATE_CACHE_MS;
    return now - c.at < ttl && now >= c.at ? c.result : null;
  } catch {
    return null;
  }
}

function writeCache(storage: Storage | null | undefined, key: string, now: number, result: UpdateResult) {
  try {
    storage?.setItem(UPDATE_CACHE_KEY, JSON.stringify({ key, at: now, result }));
  } catch {
    /* storage full / unavailable: just don't cache */
  }
}

const enc = (s: string) => s.split("/").map(encodeURIComponent).join("/");

async function getJson(f: typeof fetch, url: string): Promise<any> {
  const res = await f(url, { headers: { Accept: "application/vnd.github+json" }, credentials: "omit" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** Runs (or answers from cache) the update check. Never throws. */
export async function checkForUpdate(o: CheckOptions): Promise<UpdateResult> {
  const now = (o.now ?? Date.now)();
  const at = new Date(now).toISOString();
  const repo = o.source?.repo.trim() ?? "";
  const branch = o.source?.branch.trim() || "main";
  const deployed = o.deployed?.toLowerCase() ?? null;
  const base = { repo, branch, deployed, checkedAt: at };
  if (!repo) return { ...base, state: "disabled" };
  if (!deployed) return { ...base, state: "unknown" };

  const storage = o.storage === undefined ? (typeof localStorage !== "undefined" ? localStorage : null) : o.storage;
  const key = `${repo}@${branch}#${deployed}`;
  if (!o.force) {
    const hit = readCache(storage, key, now);
    if (hit) return hit;
  }
  const f = o.fetch ?? fetch.bind(globalThis);
  let result: UpdateResult;
  try {
    const c = await getJson(f, `${GITHUB_API}/repos/${enc(repo)}/commits/${enc(branch)}`);
    const sha = typeof c?.sha === "string" ? c.sha.toLowerCase() : "";
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("bad commit");
    const date = c.commit?.committer?.date ?? c.commit?.author?.date ?? null;
    const latest = { sha, date: typeof date === "string" ? date : null, url: typeof c.html_url === "string" ? c.html_url : commitUrl(repo, sha) };
    if (sameCommit(sha, deployed)) {
      result = { ...base, state: "upToDate", latest, url: latest.url };
    } else {
      try {
        const cmp = await getJson(f, `${GITHUB_API}/repos/${enc(repo)}/compare/${deployed}...${sha}`);
        const r = interpretCompare(cmp);
        result = { ...base, ...r, latest, url: r.state === "upToDate" ? latest.url : typeof cmp?.html_url === "string" ? cmp.html_url : compareUrl(repo, deployed, sha) };
      } catch {
        result = { ...base, state: "different", latest, url: latest.url };
      }
    }
  } catch {
    result = { ...base, state: "error" };
  }
  writeCache(storage, key, now, result);
  return result;
}
