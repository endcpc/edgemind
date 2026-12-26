/**
 * Regression for 「用 MCP 測試時，模型修改的檔案從來沒有回到專案資料夾」: in a project conversation, a final answer after an
 * MCP tool that changed files outside the project (with no project file written since) gets one file-sync notice; the
 * model then writes the file into the project and the run completes. The notice shows in the chat as a system notice.
 * The mock LLM serves a minimal MCP server (POST /mcp, one sandbox write_file tool) and the 同步測試 scenario.
 */
import { expect, test, type Page } from "@playwright/test";
import { api, createProject, ensureSetup, MOCK_LLM } from "./support/setup";

async function send(page: Page, text: string) {
  const box = page.getByPlaceholder(/輸入訊息/);
  await expect(box).toBeEnabled();
  await box.fill(text);
  await box.press("Enter");
}

let serverId: string | null = null;

test.beforeEach(async ({ page }) => {
  await ensureSetup(page);
  await api(page, "/permissions/mode", "PUT", { scope: "global", mode: "full" });
});

test.afterEach(async ({ page }) => {
  if (serverId) await api(page, `/mcp/servers/${serverId}`, "DELETE").catch(() => {});
  serverId = null;
  await api(page, "/settings/agent", "PUT", { projectFileSync: true });
  await api(page, "/permissions/mode", "PUT", { scope: "global", mode: "normal" });
});

async function addSandbox(page: Page): Promise<string> {
  const r = await api(page, "/mcp/servers", "POST", { name: `sandbox${Date.now().toString(36)}`, url: `${MOCK_LLM}/mcp` });
  serverId = r.server.id;
  expect(r.tools.map((t: any) => t.name)).toContain("write_file");
  return `mcp__${r.server.toolPrefix}__write_file`;
}

test("an MCP write without syncing back gets one notice; the model then writes the file into the project", async ({ page }) => {
  const tool = await addSandbox(page);
  const pid = await createProject(page, `同步專案 ${Date.now()}`, "full");
  await page.goto(`/?project=${pid}`);
  await send(page, `同步測試 tool=${tool} ${Date.now()}`);
  await expect(page.getByText("已同步到專案。")).toBeVisible();
  const notice = page.locator('[data-notice="file_sync"]');
  await expect(notice).toHaveCount(1);
  await expect(notice).toContainText("已提醒模型");
  await expect(page.getByText("沙盒裡的檔案已完成。")).toBeVisible();
  // the file reached the project
  const files: any[] = await api(page, `/projects/${pid}/files`);
  expect(JSON.stringify(files)).toContain("sync-test.txt");
  // after a reload the notice is still shown in its turn
  await page.reload();
  await expect(page.locator('[data-notice="file_sync"]')).toHaveCount(1);
  await expect(page.getByText("已同步到專案。")).toBeVisible();
});

test("with the setting off, the run ends after the MCP write without a notice", async ({ page }) => {
  await api(page, "/settings/agent", "PUT", { projectFileSync: false });
  const tool = await addSandbox(page);
  const pid = await createProject(page, `同步關閉 ${Date.now()}`, "full");
  await page.goto(`/?project=${pid}`);
  await send(page, `同步測試 tool=${tool} ${Date.now()}`);
  await expect(page.getByText("沙盒裡的檔案已完成。")).toBeVisible();
  await expect(page.locator('[data-notice="file_sync"]')).toHaveCount(0);
  await expect(page.getByText("已同步到專案。")).toHaveCount(0);
});
