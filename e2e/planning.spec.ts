/**
 * Task planning + guards (0.3.0) in the browser, with the mock LLM's 規劃測試 scenario: the plan gate refuses a write
 * before a plan, plan approval shows the review card, the To-do panel follows the plan live above the composer (and is
 * rebuilt after a reload), todo calls render as compact cards, and the settings / project pages carry the new controls.
 */
import { expect, test, type Page } from "@playwright/test";
import { api, createProject, ensureSetup, GUARDS_OFF, MOCK_LLM } from "./support/setup";

async function send(page: Page, text: string) {
  const box = page.getByPlaceholder(/輸入訊息/);
  await expect(box).toBeEnabled();
  await box.fill(text);
  await box.press("Enter");
}

test.beforeEach(async ({ page }) => {
  await ensureSetup(page, { guards: "on" });
});

test.afterEach(async ({ page }) => {
  await api(page, "/settings/agent", "PUT", GUARDS_OFF);
});

test("plan gate → plan review → live To-do panel → compact todo cards; the panel survives a reload", async ({ page }) => {
  await api(page, "/settings/agent", "PUT", { planApproval: true });
  const pid = await createProject(page, `規劃專案 ${Date.now()}`, "full");
  await page.goto(`/?project=${pid}`);
  const prompt = `規劃測試 ${Date.now()}`;
  await send(page, prompt);

  // the first plan waits for review
  const review = page.getByTestId("plan-review");
  await expect(review).toBeVisible();
  await expect(review).toContainText("Write plan-test.txt");
  await expect(review).toContainText("Check the file");
  // the write tried before the plan was refused by the plan gate (English tool error)
  const refused = await (await fetch(`${MOCK_LLM}/tool-result?prompt=${encodeURIComponent(prompt)}`)).json();
  expect(String(refused.result)).toContain("Blocked by task planning");
  await review.getByRole("button", { name: "核准" }).click();

  await expect(page.getByText("規劃測試完成。")).toBeVisible();
  // todo calls are compact cards, not raw JSON tool cards
  const cards = page.getByTestId("todo-card");
  await expect(cards.first()).toBeVisible();
  await expect(page.getByText("已更新待辦清單 1/2")).toBeVisible();
  await expect(page.getByText("已更新待辦清單 2/2")).toBeVisible();
  await expect(page.getByTestId("tool-card").filter({ hasText: /^todo/ })).toHaveCount(0);

  // the panel above the composer: all done → folded, unfolds on click, a done item shows its verification
  const panel = page.getByTestId("todo-panel");
  await expect(panel).toContainText("待辦清單 2/2");
  await expect(panel).toHaveAttribute("data-folded", "true");
  await panel.getByRole("button", { name: /待辦清單 2\/2/ }).click();
  await panel.getByText("Write plan-test.txt").click();
  await expect(panel.getByTestId("todo-verification")).toContainText("file_write returned ok");

  // the file reached the project
  const files: any[] = await api(page, `/projects/${pid}/files`);
  expect(JSON.stringify(files)).toContain("plan-test.txt");

  // after a reload the panel is rebuilt from the conversation's todos
  await page.reload();
  await expect(page.getByTestId("todo-panel")).toContainText("待辦清單 2/2");
  await expect(page.getByText("已更新待辦清單 2/2")).toBeVisible();
});

test("settings: the Planning and guards card saves; projects can override task planning", async ({ page }) => {
  await page.goto("/settings?tab=agent");
  const card = page.getByTestId("planning-guards");
  await expect(card).toBeVisible();
  await expect(card).toContainText("規劃與防護");
  await card.locator("#task-planning").selectOption("always");
  await card.locator("#plan-approval").click();
  await card.locator("#guard-truncation").click();
  await page.getByRole("button", { name: "儲存" }).last().click();
  await expect.poll(async () => (await api(page, "/settings/agent")).taskPlanning).toBe("always");
  const s = await api(page, "/settings/agent");
  expect(s.planApproval).toBe(true);
  expect(s.guards.truncation).toBe(false);

  const pid = await createProject(page, `覆寫專案 ${Date.now()}`);
  await page.goto(`/p/${pid}?tab=settings`);
  await page.locator("#project-task-planning").selectOption("off");
  await page.getByRole("button", { name: "儲存" }).first().click();
  await expect.poll(async () => (await api(page, `/projects/${pid}`)).taskPlanning).toBe("off");
});
