/**
 * The reply language follows the user's latest message, never memories, summaries, project instructions or earlier
 * turns. No prompt hard-codes a language to reply in (user rule, 2026-12-25): no "use English", no "use Traditional
 * Chinese", in either locale's model-facing text.
 */
import { describe, expect, it } from "vitest";
import { defaultSystemPrompt } from "../src/agent/context";
import promptsEn from "../src/i18n/prompts.en";
import promptsZhTW from "../src/i18n/prompts.zh-TW";

describe("reply language instruction", () => {
  it("en: latest message decides; injected context never does", () => {
    const p = defaultSystemPrompt("en");
    expect(p).toContain("Reply in the language (and script) of the user's latest message");
    expect(p).toContain("never let them decide the language of your reply");
    expect(p).not.toMatch(/\p{Script=Han}/u);
  });
  it("zh-TW: latest message decides; injected context never does", () => {
    const p = defaultSystemPrompt("zh-TW");
    expect(p).toContain("回答使用與使用者最新一則訊息相同的語言與文字");
    expect(p).toContain("不要讓它們決定回答的語言");
  });
  it("no model-facing text hard-codes a reply language", () => {
    for (const v of Object.values(promptsEn)) expect([v.slice(0, 60), /\b(Traditional|Simplified) Chinese\b|\bin English\b/.test(v)]).toEqual([v.slice(0, 60), false]);
    for (const v of Object.values(promptsZhTW)) expect([v.slice(0, 30), /正體中文|繁體中文|簡體中文|用英文/.test(v)]).toEqual([v.slice(0, 30), false]);
  });
});
