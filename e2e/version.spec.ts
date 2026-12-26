/**
 * Version display + update check in a real browser, with api.github.com mocked by Playwright:
 * up to date, N commits behind, a cached old page (bundle commit ≠ API commit) with its reload notice, and the check
 * turned off with a blank update source.
 */
import { expect, test, type Page, type Route } from "@playwright/test";
import { api, ensureSetup } from "./support/setup";

const LATEST = "2".repeat(40);
const OTHER = "f".repeat(40);
const cors = { "access-control-allow-origin": "*", "content-type": "application/json" };

async function mockGitHub(page: Page, opts: { head: string; compare?: Record<string, unknown> }) {
  const calls: string[] = [];
  await page.route("https://api.github.com/**", (route: Route) => {
    const url = route.request().url();
    calls.push(url);
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: { ...cors, "access-control-allow-headers": "accept" } });
    if (url.endsWith("/repos/scupro/edgemind/commits/main")) {
      return route.fulfill({ status: 200, headers: cors, body: JSON.stringify({ sha: opts.head, html_url: `https://github.com/scupro/edgemind/commit/${opts.head}`, commit: { committer: { date: "2026-12-24T08:00:00Z" } } }) });
    }
    if (url.includes("/repos/scupro/edgemind/compare/") && opts.compare) {
      return route.fulfill({ status: 200, headers: cors, body: JSON.stringify({ html_url: "https://github.com/scupro/edgemind/compare/a...b", ...opts.compare }) });
    }
    return route.fulfill({ status: 404, headers: cors, body: '{"message":"Not Found"}' });
  });
  return calls;
}

async function freshCheck(page: Page) {
  await page.evaluate(() => localStorage.removeItem("em:updateCheck"));
}

test("version in the sidebar and Settings → About; up to date / behind / outdated page / disabled", async ({ page }) => {
  await ensureSetup(page, { locale: "en" });
  await api(page, "/settings/update-source", "PUT", { repo: "scupro/edgemind", branch: "main" });
  const build = await api(page, "/version");
  expect(build.commit).toMatch(/^[0-9a-f]{40}$/); // the e2e checkout is a git repo
  expect(build.builtAt).toMatch(/^\d{4}-\d\d-\d\dT/);

  // ---- up to date
  let calls = await mockGitHub(page, { head: build.commit });
  await freshCheck(page);
  await page.goto("/settings?tab=about");
  const sidebar = page.getByRole("complementary").getByTestId("sidebar-version"); // the desktop sidebar (the mobile drawer has its own copy)
  await expect(sidebar).toContainText(`v${build.version}`);
  await expect(sidebar.getByTestId("version-commit")).toHaveText(build.commitShort);
  await expect(sidebar.getByTestId("version-commit")).toHaveAttribute("href", `https://github.com/scupro/edgemind/commit/${build.commit}`);
  await expect(page.getByTestId("about-version")).toHaveText(build.version);
  await expect(page.getByTestId("update-status")).toHaveText("Up to date");
  await expect(sidebar.getByTestId("version-up-to-date")).toBeVisible();
  expect(calls.filter((u) => u.includes("/compare/"))).toEqual([]);
  // cached: a reload asks GitHub nothing
  const before = calls.length;
  await page.reload();
  await expect(page.getByTestId("update-status")).toHaveText("Up to date");
  expect(calls.length).toBe(before);
  await page.unrouteAll({ behavior: "wait" });

  // ---- 3 commits behind
  calls = await mockGitHub(page, { head: LATEST, compare: { status: "ahead", ahead_by: 3, behind_by: 0 } });
  await freshCheck(page);
  await page.reload();
  await expect(page.getByTestId("update-status")).toContainText("3 commits behind — latest 2222222");
  await expect(sidebar.getByTestId("version-behind")).toHaveText("3 commits behind");
  await expect(sidebar.getByTestId("version-behind")).toHaveAttribute("href", "https://github.com/scupro/edgemind/compare/a...b");
  expect(calls.some((u) => u.endsWith(`/compare/${build.commit}...${LATEST}`))).toBe(true);
  await page.unrouteAll({ behavior: "wait" });

  // ---- the API now runs another commit than this page (a cached old frontend): notice + reload
  await mockGitHub(page, { head: OTHER });
  const swap = async (route: Route) => {
    const res = await route.fetch();
    const body = await res.json();
    if (body.build) body.build = { ...body.build, commit: OTHER, commitShort: OTHER.slice(0, 7) };
    else Object.assign(body, { commit: OTHER, commitShort: OTHER.slice(0, 7) });
    await route.fulfill({ response: res, json: body });
  };
  await page.route("**/api/status", swap);
  await page.route("**/api/version", swap);
  await page.reload();
  const notice = page.getByTestId("page-outdated");
  await expect(notice).toContainText("A newer version of EdgeMind has been deployed");
  await expect(page.getByText("This page's build")).toBeVisible();
  await page.unroute("**/api/status");
  await page.unroute("**/api/version");
  await notice.getByRole("button", { name: "Reload" }).click();
  await page.waitForLoadState("load");
  await expect(page.getByTestId("about-version")).toBeVisible();
  await expect(page.getByTestId("page-outdated")).toHaveCount(0);
  await page.unrouteAll({ behavior: "wait" });

  // ---- disabled: blank update source ⇒ no GitHub requests, commit shown without a link
  calls = await mockGitHub(page, { head: LATEST });
  await freshCheck(page);
  await page.reload();
  await page.getByLabel("Update source").fill("");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByTestId("update-status")).toHaveText("No update source set; the update check is off");
  await expect(page.getByRole("button", { name: "Check now" })).toBeDisabled();
  await freshCheck(page);
  const n = calls.length;
  await page.reload();
  await expect(page.getByTestId("update-status")).toHaveText("No update source set; the update check is off");
  await expect(sidebar).toContainText(build.commitShort);
  await expect(sidebar.getByTestId("version-commit")).toHaveCount(0);
  expect(calls.length).toBe(n);
  expect((await api(page, "/settings/update-source")).repo).toBe("");

  await api(page, "/settings/update-source", "PUT", { repo: "scupro/edgemind", branch: "main" });
});
