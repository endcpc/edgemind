import { describe, expect, it } from "vitest";
import { checkForUpdate, interpretCompare, isPageOutdated, sameCommit, UPDATE_CACHE_KEY, type CheckOptions } from "./update-check";

const DEPLOYED = "1".repeat(40);
const LATEST = "2".repeat(40);
const SRC = { repo: "scupro/edgemind", branch: "main" };
const build = (commit: string | null) => ({ version: "0.1.0", commit, commitShort: commit?.slice(0, 7) ?? null, branch: null, builtAt: null });

function memStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
}

/** fetch stub: routes by URL suffix, records calls. */
function gh(routes: Record<string, () => Response>) {
  const calls: string[] = [];
  const f = (async (u: RequestInfo | URL) => {
    const url = String(u);
    calls.push(url);
    for (const [k, r] of Object.entries(routes)) if (url.endsWith(k)) return r();
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { f, calls };
}
const commitRes = (sha = LATEST) => () => Response.json({ sha, html_url: `https://github.com/scupro/edgemind/commit/${sha}`, commit: { committer: { date: "2026-12-24T08:00:00Z" } } });
const run = (o: Partial<CheckOptions> & { fetch: typeof fetch }) => checkForUpdate({ source: SRC, deployed: DEPLOYED, storage: memStorage(), now: () => 1_000_000, ...o });

describe("comparison helpers", () => {
  it("sameCommit allows short SHAs on either side", () => {
    expect(sameCommit("abcdef1234", "ABCDEF1")).toBe(true);
    expect(sameCommit("abcdef1", "abcdef2")).toBe(false);
    expect(sameCommit("abc", "abc")).toBe(false); // too short to trust
    expect(sameCommit(null, "abcdef1")).toBe(false);
  });

  it("page outdated only when both commits are known and differ", () => {
    expect(isPageOutdated(build(DEPLOYED), build(LATEST))).toBe(true);
    expect(isPageOutdated(build(DEPLOYED), build(DEPLOYED.slice(0, 7)))).toBe(false);
    expect(isPageOutdated(build(null), build(LATEST))).toBe(false);
    expect(isPageOutdated(build(DEPLOYED), null)).toBe(false);
  });

  it("maps GitHub compare (base=deployed, head=latest) to behind / ahead / diverged", () => {
    expect(interpretCompare({ status: "ahead", ahead_by: 3, behind_by: 0 })).toEqual({ state: "behind", behindBy: 3 });
    expect(interpretCompare({ status: "behind", ahead_by: 0, behind_by: 2 })).toEqual({ state: "ahead", aheadBy: 2 });
    expect(interpretCompare({ status: "diverged", ahead_by: 4, behind_by: 1 })).toEqual({ state: "diverged", behindBy: 4, aheadBy: 1 });
    expect(interpretCompare({ status: "identical" })).toEqual({ state: "upToDate" });
    expect(interpretCompare({})).toEqual({ state: "different" });
  });
});

describe("checkForUpdate", () => {
  it("disabled without a repo and unknown without a deployed commit (no requests)", async () => {
    const { f, calls } = gh({});
    expect((await run({ fetch: f, source: { repo: "", branch: "main" } })).state).toBe("disabled");
    expect((await run({ fetch: f, source: null })).state).toBe("disabled");
    expect((await run({ fetch: f, deployed: null })).state).toBe("unknown");
    expect(calls).toEqual([]);
  });

  it("up to date when the branch head is the deployed commit (one request)", async () => {
    const { f, calls } = gh({ "/repos/scupro/edgemind/commits/main": commitRes(DEPLOYED) });
    const r = await run({ fetch: f });
    expect(r.state).toBe("upToDate");
    expect(calls).toEqual(["https://api.github.com/repos/scupro/edgemind/commits/main"]);
  });

  it("N commits behind, with the latest commit, its date and the compare link", async () => {
    const { f, calls } = gh({
      "/commits/main": commitRes(),
      [`/compare/${DEPLOYED}...${LATEST}`]: () => Response.json({ status: "ahead", ahead_by: 5, behind_by: 0, html_url: "https://github.com/scupro/edgemind/compare/x...y" }),
    });
    const r = await run({ fetch: f });
    expect(r).toMatchObject({ state: "behind", behindBy: 5, latest: { sha: LATEST, date: "2026-12-24T08:00:00Z" }, url: "https://github.com/scupro/edgemind/compare/x...y" });
    expect(calls).toHaveLength(2);
  });

  it("a fork ahead / diverged says so; a commit unknown upstream is 'different'", async () => {
    const ahead = gh({ "/commits/main": commitRes(), "...2222222222222222222222222222222222222222": () => Response.json({ status: "behind", ahead_by: 0, behind_by: 2 }) });
    expect(await run({ fetch: ahead.f })).toMatchObject({ state: "ahead", aheadBy: 2 });
    const div = gh({ "/commits/main": commitRes(), "...2222222222222222222222222222222222222222": () => Response.json({ status: "diverged", ahead_by: 1, behind_by: 3 }) });
    expect(await run({ fetch: div.f })).toMatchObject({ state: "diverged", behindBy: 1, aheadBy: 3 });
    const missing = gh({ "/commits/main": commitRes() }); // compare → 404
    expect(await run({ fetch: missing.f })).toMatchObject({ state: "different", latest: { sha: LATEST } });
  });

  it("rate limit / network failure ⇒ silent 'error'", async () => {
    const limited = gh({ "/commits/main": () => new Response('{"message":"API rate limit exceeded"}', { status: 403 }) });
    expect((await run({ fetch: limited.f })).state).toBe("error");
    const offline = (async () => { throw new TypeError("Failed to fetch"); }) as typeof fetch;
    expect((await run({ fetch: offline })).state).toBe("error");
  });

  it("caches for 6 hours per repo/branch/deployed commit (errors for 1 hour); force skips the cache", async () => {
    const storage = memStorage();
    let now = 1_000_000;
    const { f, calls } = gh({ "/commits/main": commitRes(DEPLOYED) });
    const opts = { fetch: f, storage, now: () => now };
    await run(opts);
    now += 5 * 60 * 60_000;
    expect((await run(opts)).state).toBe("upToDate");
    expect(calls).toHaveLength(1);
    await run({ ...opts, force: true });
    expect(calls).toHaveLength(2);
    now += 6 * 60 * 60_000 + 1;
    await run(opts);
    expect(calls).toHaveLength(3);
    await run({ ...opts, source: { repo: "me/fork", branch: "main" } }); // other source ⇒ not the cached answer
    expect(calls).toHaveLength(4);
    expect(JSON.parse(storage.m.get(UPDATE_CACHE_KEY)!).key).toBe(`me/fork@main#${DEPLOYED}`);

    const s2 = memStorage();
    const bad = gh({ "/commits/main": () => new Response("", { status: 403 }) });
    let t2 = 0;
    await run({ fetch: bad.f, storage: s2, now: () => t2 });
    t2 += 30 * 60_000;
    await run({ fetch: bad.f, storage: s2, now: () => t2 });
    expect(bad.calls).toHaveLength(1);
    t2 += 31 * 60_000;
    await run({ fetch: bad.f, storage: s2, now: () => t2 });
    expect(bad.calls).toHaveLength(2);
  });
});
