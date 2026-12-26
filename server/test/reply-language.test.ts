/**
 * English UI ⇒ the system prompt ties the reply language to the user's latest message, so Chinese memories, summaries,
 * project instructions or earlier Chinese turns don't pull the model back into Chinese. zh-TW keeps its original line.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_SYSTEM_PROMPT, defaultSystemPrompt } from "../src/agent/context";

describe("reply language instruction", () => {
  it("en: latest message decides; injected context never does; English when unclear", () => {
    const p = defaultSystemPrompt("en");
    expect(p).toContain("Reply in the language of the user's latest message");
    expect(p).toContain("never let them, or the language of earlier messages, decide the language of your reply");
    expect(p).toContain("reply in English");
    expect(p).not.toMatch(/\p{Script=Han}/u);
  });
  it("zh-TW: unchanged", () => {
    expect(defaultSystemPrompt("zh-TW")).toBe(DEFAULT_SYSTEM_PROMPT);
    expect(DEFAULT_SYSTEM_PROMPT).toContain("回答使用與使用者相同的語言；使用者使用中文時，一律使用正體中文。");
  });
});
