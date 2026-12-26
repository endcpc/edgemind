/**
 * "EdgeMind is the agent's name and must not be used for any project name" (user rule, 2026-12-25): every run's system
 * prompt carries the assistant-name rule, in English in every locale, also under a custom system prompt. The rule only
 * forbids the name: creating / naming things stays allowed. (No built-in tool lets the model create or rename a project,
 * so there is no tool-side rejection to test; projects are created / renamed from the user's UI only.)
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import promptsEn from "../src/i18n/prompts.en";
import promptsZhTW from "../src/i18n/prompts.zh-TW";
import { setSetting } from "../src/lib/settings";
import { Harness, textReply } from "./harness";

const h = new Harness({ guardsOff: true });
const RULE = promptsEn["prompt.agent.context.assistantNameRule"];

beforeAll(() => h.setup());
afterAll(() => h.teardown());
beforeEach(async () => {
  h.script = [];
  h.llmBodies = [];
  await h.t.database.query(`DELETE FROM settings WHERE key IN ('system_prompt','ui_locale')`);
});

describe("assistant-name rule", () => {
  it("names EdgeMind as the assistant's own name and forbids it (any case, as part of a name) for the user's things", () => {
    expect(RULE).toContain("Your name, EdgeMind, is your own name as the assistant");
    expect(RULE).toMatch(/any letter case/);
    expect(RULE).toContain("edgemind-app");
    for (const w of ["project", "folder", "repository", "package", "module", "app", "file", "database", "MCP", "server"]) expect([w, RULE.includes(w)]).toEqual([w, true]);
    expect(RULE).toContain("unless the user explicitly asks for that name");
    expect(promptsZhTW["prompt.agent.context.assistantNameRule"]).toContain("edgemind-app");
  });

  it("is in the system prompt right after the base prompt, English in en and zh-TW, also with a custom system prompt", async () => {
    expect((await h.client().req("PUT", "/settings/locale", { locale: "en" })).status).toBe(200);
    h.script = [textReply("a")];
    await h.chat({ content: "hi" });
    const en = h.llmBodies[0].messages[0].content as string;
    expect(en.startsWith("You are EdgeMind")).toBe(true);
    expect(en).toContain(`\n\n${RULE}`);

    expect((await h.client().req("PUT", "/settings/locale", { locale: "zh-TW" })).status).toBe(200);
    h.llmBodies = [];
    h.script = [textReply("b")];
    await h.chat({ content: "嗨" });
    const zh = h.llmBodies[0].messages[0].content as string;
    expect(zh).toContain("你是 EdgeMind");
    expect(zh).toContain(`\n\n${RULE}`);

    await setSetting(h.t.database, "system_prompt", "Be terse.");
    h.llmBodies = [];
    h.script = [textReply("c")];
    await h.chat({ content: "hi" });
    expect(h.llmBodies[0].messages[0].content).toBe(`Be terse.\n\n${RULE}`);
  });
});
