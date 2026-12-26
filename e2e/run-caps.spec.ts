/**
 * Regression for 「任務會自己斷掉，遠低於全部權限的步數；開背景也一樣；斷掉後也沒有繼續執行的按鈕」:
 *  - a run that stops at a step cap shows which limit it reached and a 繼續執行 button (stream and background mode,
 *    and again after a reload); clicking it continues the same run with a fresh allowance until it finishes;
 *  - in 全部權限 mode the full-mode step cap is the limit (not the smaller per-run max_steps).
 * The mock LLM calls `echo` once per step for prompts containing 步數測試 until 3 tool results are in, then answers.
 */
import { expect, test, type Page } from "@playwright/test";
import { api, ensureSetup } from "./support/setup";

async function send(page: Page, text: string) {
  const box = page.getByPlaceholder(/輸入訊息/);
  await expect(box).toBeEnabled();
  await box.fill(text);
  await box.press("Enter");
}

test.beforeEach(async ({ page }) => {
  await ensureSetup(page);
  await api(page, "/permissions/mode", "PUT", { scope: "global", mode: "normal" });
  await api(page, "/settings/agent", "PUT", { maxSteps: 2, fullModeCaps: { maxSteps: 50, maxTokens: 2_000_000, maxCostUsd: null } });
});

test.afterEach(async ({ page }) => {
  await api(page, "/settings/agent", "PUT", { maxSteps: 25, fullModeCaps: { maxSteps: 50, maxTokens: 2_000_000, maxCostUsd: null } });
  await api(page, "/permissions/mode", "PUT", { scope: "global", mode: "normal" });
});

test("a run stopped at the step limit shows the limit and 繼續執行, also after a reload; continuing finishes it", async ({ page }) => {
  await page.goto("/");
  await send(page, `步數測試 串流 ${Date.now()}`);
  const notice = page.getByTestId("cap-stop");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("已達每次執行的步數上限（2 步）");
  await expect(page.getByText("步數測試完成。")).toHaveCount(0);

  // after a reload the notice and the button are still there
  await page.reload();
  await expect(page.getByTestId("cap-stop")).toBeVisible();
  await expect(page.getByTestId("cap-stop")).toContainText("2 步");

  await page.getByTestId("cap-stop").getByRole("button", { name: "繼續執行" }).click();
  await expect(page.getByText("步數測試完成。")).toBeVisible();
  await expect(page.getByTestId("cap-stop")).toHaveCount(0);
  // the same run went on (no new run): it now ended normally
  const id = page.url().split("/c/")[1];
  const conv = await api(page, `/conversations/${id}/messages`);
  expect(conv.latestRun).toMatchObject({ status: "completed", finishReason: "stop", continuable: false });
  expect(conv.messages.filter((m: any) => m.role === "user")).toHaveLength(1);
});

test("background mode: the cap notice and 繼續執行 work the same way", async ({ page }) => {
  await page.evaluate(() => localStorage.setItem("em:background", "1"));
  await page.goto("/");
  await send(page, `步數測試 背景 ${Date.now()}`);
  const notice = page.getByTestId("cap-stop");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("2 步");
  await notice.getByRole("button", { name: "繼續執行" }).click();
  await expect(page.getByText("步數測試完成。")).toBeVisible();
  await expect(page.getByTestId("cap-stop")).toHaveCount(0);
  const id = page.url().split("/c/")[1];
  const conv = await api(page, `/conversations/${id}/messages`);
  expect(conv.latestRun).toMatchObject({ status: "completed", finishReason: "stop" });
});

test("全部權限 mode runs up to the full-mode step cap, not the per-run step limit", async ({ page }) => {
  await api(page, "/permissions/mode", "PUT", { scope: "global", mode: "full" });
  await api(page, "/settings/agent", "PUT", { maxSteps: 2, fullModeCaps: { maxSteps: 3, maxTokens: null, maxCostUsd: null } });
  await page.goto("/");
  await send(page, `步數測試 全部權限 ${Date.now()}`);
  const notice = page.getByTestId("cap-stop");
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("已達全部權限模式的步數上限（3 步）");
  await notice.getByRole("button", { name: "繼續執行" }).click();
  await expect(page.getByText("步數測試完成。")).toBeVisible();
});
