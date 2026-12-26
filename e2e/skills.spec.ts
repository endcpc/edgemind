/**
 * Skills the model must actually follow: a SKILL.md loaded with skill_load is in the system prompt of the very next
 * model request ("# Active Skills") and of later runs in the same conversation; a skill switched to 一律載入 (always
 * load) in 設定 → Skills is in the system prompt of a new conversation's first request.
 */
import { expect, test, type Page } from "@playwright/test";
import { api, ensureSetup, MOCK_LLM } from "./support/setup";

const BUILTIN = ["e2b-sandbox", "self-hosted-runner", "vercel-sandbox"];
const md = (name: string, description: string, body: string) => `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}`;

async function systemsFor(prompt: string, atLeast: number): Promise<string[]> {
  for (let i = 0; i < 60; i++) {
    const r = await (await fetch(`${MOCK_LLM}/systems?prompt=${encodeURIComponent(prompt)}`)).json();
    if (r.systems.length >= atLeast) return r.systems;
    await new Promise((res) => setTimeout(res, 500));
  }
  throw new Error(`fewer than ${atLeast} model requests for ${prompt}`);
}

async function send(page: Page, text: string) {
  const box = page.getByPlaceholder(/輸入訊息/);
  await expect(box).toBeEnabled();
  await box.fill(text);
  await box.press("Enter");
}

test.beforeEach(async ({ page }) => {
  await ensureSetup(page);
  await api(page, "/permissions/mode", "PUT", { scope: "global", mode: "full" });
  for (const s of await api(page, "/skills")) if (!BUILTIN.includes(s.name)) await api(page, `/skills/${s.id}`, "DELETE");
});

test("a loaded skill is in the next model request's system prompt and stays active in the conversation", async ({ page }) => {
  await api(page, "/skills", "POST", { content: md("e2e-brainstorm", "Use before building anything", "# Brainstorm\nE2E-MARKER-BRAIN: ask one question at a time and wait for approval.\n") });
  const prompt = `技能測試:e2e-brainstorm ${Date.now()}`;
  await page.goto("/");
  await send(page, prompt);
  await expect(page.getByText("技能已載入。")).toBeVisible();
  const [first, second] = await systemsFor(prompt, 2);
  expect(first).not.toContain("# Active Skills");
  expect(first).toContain("- e2e-brainstorm: Use before building anything");
  expect(second).toContain("# Active Skills");
  expect(second).toContain("## Skill: e2e-brainstorm\n# Brainstorm\nE2E-MARKER-BRAIN");

  // a later run in the same conversation: active from its first request
  await send(page, "純文字 追問");
  await expect(page.getByText("技能已載入。")).toHaveCount(2);
  const all = await systemsFor(prompt, 3);
  expect(all[2]).toContain("E2E-MARKER-BRAIN");
});

test("設定 → Skills: 一律載入 puts the skill into every new conversation from the first request", async ({ page }) => {
  const s = await api(page, "/skills", "POST", { content: md("e2e-always", "Ground rules for every conversation", "E2E-MARKER-ALWAYS: check the skills first.\n") });
  expect(s.alwaysLoad).toBe(false);
  await page.goto("/settings?tab=skills");
  const row = page.locator("div.divide-y > div").filter({ hasText: "e2e-always" });
  const toggle = row.getByRole("switch", { name: "一律載入" });
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect.poll(async () => (await api(page, `/skills/${s.id}`)).alwaysLoad).toBe(true);
  await page.reload();
  await expect(page.locator("div.divide-y > div").filter({ hasText: "e2e-always" }).getByRole("switch", { name: "一律載入" })).toBeChecked();

  const prompt = `純文字 一律載入 ${Date.now()}`;
  await page.goto("/");
  await send(page, prompt);
  await expect(page.getByText("收到。")).toBeVisible();
  const [first] = await systemsFor(prompt, 1);
  expect(first).toContain("# Active Skills");
  expect(first).toContain("## Skill: e2e-always\nE2E-MARKER-ALWAYS");

  // switching it off again in the UI: a new conversation no longer gets it
  await page.goto("/settings?tab=skills");
  const toggle2 = page.locator("div.divide-y > div").filter({ hasText: "e2e-always" }).getByRole("switch", { name: "一律載入" });
  await toggle2.click();
  await expect(toggle2).not.toBeChecked();
  await expect.poll(async () => (await api(page, `/skills/${s.id}`)).alwaysLoad).toBe(false);
  const prompt2 = `純文字 不再載入 ${Date.now()}`;
  await page.goto("/");
  await send(page, prompt2);
  await expect(page.getByText("收到。")).toBeVisible();
  const [again] = await systemsFor(prompt2, 1);
  expect(again).not.toContain("# Active Skills");
});
