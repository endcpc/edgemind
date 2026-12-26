import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildInfo, normalizeBranch, normalizeCommit, COMMIT_ENV } from "../../scripts/build-info.mjs";
import { BUILD_INFO, sanitizeBuildInfo } from "../src/build-info";
import { createApp } from "../src/app";
import { normalizeRepo, readUpdateSource } from "../src/routes/version";
import { Harness } from "./harness";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);
const E = "e".repeat(40);
const now = new Date("2026-12-25T10:00:00.000Z");
const gitWith = (head: string | null, branch: string | null = "main") => (args: string[]) =>
  args.join(" ") === "rev-parse HEAD" ? head : args.join(" ") === "rev-parse --abbrev-ref HEAD" ? branch : null;

describe("build info: commit source resolution", () => {
  it("follows EDGEMIND_COMMIT → COMMIT_REF → VERCEL_GIT_COMMIT_SHA → CF_PAGES_COMMIT_SHA → git", () => {
    expect(COMMIT_ENV).toEqual(["EDGEMIND_COMMIT", "COMMIT_REF", "VERCEL_GIT_COMMIT_SHA", "CF_PAGES_COMMIT_SHA"]);
    const all = { EDGEMIND_COMMIT: A, COMMIT_REF: B, VERCEL_GIT_COMMIT_SHA: C, CF_PAGES_COMMIT_SHA: D };
    const git = gitWith(E);
    expect(resolveBuildInfo({ env: all, git, now }).commit).toBe(A);
    expect(resolveBuildInfo({ env: { ...all, EDGEMIND_COMMIT: "" }, git, now }).commit).toBe(B);
    expect(resolveBuildInfo({ env: { VERCEL_GIT_COMMIT_SHA: C, CF_PAGES_COMMIT_SHA: D }, git, now }).commit).toBe(C);
    expect(resolveBuildInfo({ env: { CF_PAGES_COMMIT_SHA: D }, git, now }).commit).toBe(D);
    const fromGit = resolveBuildInfo({ env: {}, git, now, version: "1.2.3" });
    expect(fromGit).toEqual({ version: "1.2.3", commit: E, commitShort: "eeeeeee", branch: "main", builtAt: "2026-12-25T10:00:00.000Z" });
  });

  it("is null (unknown) without any source, and skips malformed values", () => {
    expect(resolveBuildInfo({ env: {}, git: () => null, now })).toMatchObject({ commit: null, commitShort: null, branch: null });
    expect(resolveBuildInfo({ env: { EDGEMIND_COMMIT: "not-a-sha", COMMIT_REF: "  " + B.toUpperCase() + "\n" }, now }).commit).toBe(B);
    expect(normalizeCommit("abc12")).toBeNull();
    expect(normalizeCommit("abc1234")).toBe("abc1234");
    expect(resolveBuildInfo({ env: { EDGEMIND_COMMIT: "abc1234" }, now }).commitShort).toBe("abc1234");
  });

  it("resolves the branch from the platform env, and from git only for a git commit", () => {
    expect(resolveBuildInfo({ env: { COMMIT_REF: B, BRANCH: "feature/x" }, git: gitWith(E, "other"), now }).branch).toBe("feature/x");
    expect(resolveBuildInfo({ env: { COMMIT_REF: B, HEAD: "deploy-preview" }, now }).branch).toBe("deploy-preview");
    expect(resolveBuildInfo({ env: { VERCEL_GIT_COMMIT_SHA: C, VERCEL_GIT_COMMIT_REF: "main" }, now }).branch).toBe("main");
    expect(resolveBuildInfo({ env: { CF_PAGES_COMMIT_SHA: D, CF_PAGES_BRANCH: "prod" }, now }).branch).toBe("prod");
    expect(resolveBuildInfo({ env: { EDGEMIND_COMMIT: A, EDGEMIND_BRANCH: "release" }, now }).branch).toBe("release");
    // an explicit commit from the env is not paired with whatever the local checkout has
    expect(resolveBuildInfo({ env: { EDGEMIND_COMMIT: A }, git: gitWith(E, "local"), now }).branch).toBeNull();
    // detached HEAD (CI checkouts) ⇒ no branch
    expect(resolveBuildInfo({ env: {}, git: gitWith(E, "HEAD"), now }).branch).toBeNull();
    expect(normalizeBranch("refs/heads/main")).toBe("main");
    expect(normalizeBranch("bad name")).toBeNull();
  });
});

describe("build info: server side", () => {
  it("sanitizes the generated file", () => {
    expect(sanitizeBuildInfo(null)).toEqual({ version: "0.0.0", commit: null, commitShort: null, branch: null, builtAt: null });
    expect(sanitizeBuildInfo({ version: "2.0.0", commit: A.toUpperCase(), branch: "main", builtAt: "2026-12-25T10:00:00Z" }))
      .toEqual({ version: "2.0.0", commit: A, commitShort: "aaaaaaa", branch: "main", builtAt: "2026-12-25T10:00:00.000Z" });
    expect(sanitizeBuildInfo({ commit: "<script>", builtAt: "yesterday" })).toMatchObject({ commit: null, builtAt: null });
  });

  it("GET /api/version and /api/status report the build without env or DB", async () => {
    const app = createApp({ getDatabase: () => { throw new Error("should not be called"); } });
    const v = await app.request("/api/version", {}, {});
    expect(v.status).toBe(200);
    const body = await v.json();
    expect(body).toEqual(BUILD_INFO);
    expect(Object.keys(body).sort()).toEqual(["branch", "builtAt", "commit", "commitShort", "version"]);
    const s = await (await app.request("/api/status", {}, {})).json();
    expect(s.build).toEqual(BUILD_INFO);
    expect(s.version).toBe(BUILD_INFO.version);
  });

  it("normalizes the update source", () => {
    expect(normalizeRepo("scupro/edgemind")).toBe("scupro/edgemind");
    expect(normalizeRepo(" https://github.com/me/edgemind.git ")).toBe("me/edgemind");
    expect(normalizeRepo("github.com/me/edgemind/tree/main")).toBe("me/edgemind");
    expect(normalizeRepo("")).toBe("");
    expect(normalizeRepo("not a repo")).toBeNull();
    expect(normalizeRepo("https://gitlab.com/a/b")).toBeNull();
    expect(readUpdateSource(undefined)).toEqual({ repo: "scupro/edgemind", branch: "main" });
    expect(readUpdateSource({ repo: "", branch: "main" })).toEqual({ repo: "", branch: "main" });
  });
});

describe("update source setting", () => {
  const h = new Harness();
  beforeAll(() => h.setup());
  afterAll(() => h.teardown());

  it("defaults to scupro/edgemind @ main, saves, disables with a blank repo, rejects junk (localized), needs sign-in", async () => {
    const c = h.client();
    expect((await c.get("/settings/update-source")).body).toEqual({ repo: "scupro/edgemind", branch: "main" });
    expect((await c.req("PUT", "/settings/update-source", { repo: "https://github.com/me/edgemind", branch: "dev" })).body).toEqual({ repo: "me/edgemind", branch: "dev" });
    expect((await c.get("/settings/update-source")).body).toEqual({ repo: "me/edgemind", branch: "dev" });
    expect((await c.req("PUT", "/settings/update-source", { repo: "", branch: "" })).body).toEqual({ repo: "", branch: "main" });
    expect((await c.get("/settings/update-source")).body).toEqual({ repo: "", branch: "main" });
    const bad = await c.req("PUT", "/settings/update-source", { repo: "no spaces allowed", branch: "main" }, { headers: { "x-edgemind-locale": "zh-TW" } });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toContain("擁有者/儲存庫");
    const badBranch = await c.req("PUT", "/settings/update-source", { repo: "a/b", branch: "x..y" }, { headers: { "x-edgemind-locale": "en" } });
    expect(badBranch.status).toBe(400);
    expect(badBranch.body.message).toBe("The update source branch name is invalid");
    const anon = await h.app().request("http://localhost/api/settings/update-source", {}, h.env);
    expect(anon.status).toBe(401);
  });
});
