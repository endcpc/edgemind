/**
 * Model-facing text identity (docs/i18n.md → "Model-facing text"):
 *  1. zh-TW (no language chosen): every request sent to the model in a fixed scenario is byte-identical to what `main`
 *     sent — fixtures/prompts-zh-TW.main.json was captured by running prompt-scenario.ts against the main tree — EXCEPT
 *     the tool definitions and the skill text, which are English in every locale (docs/i18n.md): the tool definitions
 *     have main's tool names and schema keys with English descriptions, and main's skills section (heading, intro and
 *     built-in skill descriptions) is replaced by its English version. Everything else stays byte-identical.
 *  2. en: the same scenario sends English prompts, with the same tool names, the same schema structure / keys and the
 *     same message structure; only descriptions and injected text differ. User text is passed through untouched.
 * Real-model behavior can't be tested here (no LLM API key in CI): the mock model only records requests.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Harness } from "./harness";
import { S3Mock } from "./s3-mock";
import { runScenario, USER_TEXT } from "./prompt-scenario";
import promptsZhTW from "../src/i18n/prompts.zh-TW";
import promptsEn from "../src/i18n/prompts.en";
import { BUILTIN_SKILLS } from "../src/skills/builtin";
import { LEGACY_ZH_E2B_SKILL_MD, LEGACY_ZH_RUNNER_SKILL_MD, LEGACY_ZH_VERCEL_SKILL_MD } from "../src/skills/builtin-legacy";
import { parseSkillMd } from "../src/skills/frontmatter";
import { defaultSystemPrompt } from "../src/agent/context";

const FIXTURE = new URL("./fixtures/prompts-zh-TW.main.json", import.meta.url);
const HAN = /\p{Script=Han}/u;

/** Schema with descriptions removed: names, keys, types, enums, required lists. */
function shape(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(shape);
  if (!v || typeof v !== "object") return v;
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => k !== "description").map(([k, x]) => [k, shape(x)]));
}

/** Message structure (roles, part kinds, tool call ids / names / arguments) without the text that's allowed to differ. */
function skeleton(body: any) {
  return (body.messages as any[]).map((m) => ({ role: m.role, toolCallId: m.tool_call_id, calls: m.tool_calls?.map((t: any) => ({ id: t.id, name: t.function.name, args: t.function.arguments })) }));
}

/** Text before `{param}` in a catalog entry. */
const head = (text: string, param: string) => text.slice(0, text.indexOf(`{${param}}`));
const skillDesc = (md: string) => String(parseSkillMd(md).frontmatter.description).trim().replace(/\s+/g, " ").slice(0, 300);
const LEGACY_SKILL_MD: Record<string, string> = { "e2b-sandbox": LEGACY_ZH_E2B_SKILL_MD, "self-hosted-runner": LEGACY_ZH_RUNNER_SKILL_MD, "vercel-sandbox": LEGACY_ZH_VERCEL_SKILL_MD };

/**
 * main's zh-TW skills intro. 2026-12-25: the English intro intentionally grew (check Skills before replying, loaded
 * Skills stay active, and how to map tool names used by Skills written for other agents such as Claude Code), and the
 * zh-TW catalog entry was updated with it — so main's text is kept here, like MAIN_ZH_REPLY_LINE below.
 */
const MAIN_ZH_SKILL_INTRO = "任務符合下列某個 Skill 的描述時，先用 skill_load 載入它的完整指示再執行；不相關時不要載入。\n";

/**
 * main's zh-TW system prompt with its skill text turned into the English skill text this version sends in every
 * locale: the "# 可用的 Skills" heading + intro, and each built-in's "- name：zh description" line. JSON in, JSON out.
 */
function skillTextToEnglish(json: string): string {
  const j = (x: string) => JSON.stringify(x).slice(1, -1);
  const pairs: [string, string][] = [
    [head(promptsZhTW["prompt.agent.context.availableSkills"], "skills") + MAIN_ZH_SKILL_INTRO,
      head(promptsEn["prompt.agent.context.availableSkills"], "skills") + head(promptsEn["prompt.tools.skills.whenTheTaskMatchesThe"], "lines")],
    ...BUILTIN_SKILLS.map((b): [string, string] => [`- ${b.name}：${skillDesc(LEGACY_SKILL_MD[b.name])}`, `- ${b.name}: ${skillDesc(b.files["SKILL.md"])}`]),
  ];
  for (const [zh, en] of pairs) {
    expect([zh.slice(0, 40), json.includes(j(zh))]).toEqual([zh.slice(0, 40), true]); // main really had it
    json = json.split(j(zh)).join(j(en));
  }
  return json;
}

/**
 * main's zh-TW reply-language line → this version's (2026-12-25: the latest message decides; no prompt hard-codes a
 * language). The only intended change to the zh-TW system prompt. JSON in, JSON out.
 */
const MAIN_ZH_REPLY_LINE = "回答使用與使用者相同的語言；使用者使用中文時，一律使用正體中文。";
function replyLanguageLine(json: string): string {
  const j = (x: string) => JSON.stringify(x).slice(1, -1);
  expect(json.includes(j(MAIN_ZH_REPLY_LINE))).toBe(true); // main really had it
  return json.split(j(MAIN_ZH_REPLY_LINE)).join(j(promptsZhTW["prompt.agent.context.replyInTheSameLanguage"]));
}

/**
 * 2026-12-25: project conversations' system prompt gained the "# Project files" rule (project files are the deliverable;
 * files changed outside them must be written back), right after the project instructions. Like the tool definitions it
 * is English in every locale (AGENT_RULES_LOCALE), so in zh-TW it is the one intended addition to main's system prompt.
 * Every scenario request is in a project conversation. JSON in, JSON out.
 */
function projectFilesRule(json: string): string {
  const j = (x: string) => JSON.stringify(x).slice(1, -1);
  const instructions = promptsZhTW["prompt.agent.context.projectInstructions"].replace("{name}", USER_TEXT[2]).replace("{instructions}", USER_TEXT[1]);
  expect(json.includes(j(instructions))).toBe(true); // main really had it
  return json.split(j(instructions)).join(j(`${instructions}\n\n${promptsEn["prompt.agent.context.projectFilesSync"]}`));
}

/**
 * 2026-12-25: the assistant-name rule (never use "EdgeMind" to name the user's things) follows the base system prompt in
 * every conversation, in English in every locale (AGENT_RULES_LOCALE): the other intended addition to main's zh-TW
 * system prompt. Applied after replyLanguageLine (the base prompt's reply line is already this version's). JSON in, JSON out.
 */
function assistantNameRule(json: string): string {
  const j = (x: string) => JSON.stringify(x).slice(1, -1);
  const base = defaultSystemPrompt("zh-TW");
  expect(json.includes(j(base))).toBe(true);
  return json.split(j(base)).join(j(`${base}\n\n${promptsEn["prompt.agent.context.assistantNameRule"]}`));
}

/**
 * 0.3.0 (2026-12-25): the intended schema additions to main's tool definitions — file_write / file_edit gained
 * `allowShrink` + `reason` (truncation guard), todo gained item `id` / `verification` and the compact `update` form.
 * Those tools take this version's shape after checking it only adds to main's (every main property is still there,
 * unchanged, and `required` lists are the same). Every other tool must match main exactly.
 */
const EXTENDED_TOOLS = ["file_write", "file_edit", "todo"];
function schemaAdditions(mainTools: any, curTools: any): any {
  return mainTools.map((t: any) => {
    const name = t.function.name;
    if (!EXTENDED_TOOLS.includes(name)) return t;
    const cur = curTools.find((x: any) => x.function.name === name);
    const mp = t.function.parameters, cp = cur.function.parameters;
    expect([name, cp.required]).toEqual([name, mp.required]);
    for (const [k, v] of Object.entries(mp.properties as Record<string, any>)) {
      if (k === "items" && name === "todo") {
        // item objects gained id / verification; content / status and the required list are main's
        for (const [ik, iv] of Object.entries(v.items.properties)) expect([name, ik, cp.properties.items.items.properties[ik]]).toEqual([name, ik, iv]);
        expect(cp.properties.items.items.required).toEqual(v.items.required);
      } else expect([name, k, cp.properties[k]]).toEqual([name, k, v]);
    }
    return cur;
  });
}

describe("prompt catalogs", () => {
  const placeholders = (x: string) => [...new Set([...x.matchAll(/\{([\w$]+)\}/g)].map((m) => m[1]))].sort();
  /** Tool / parameter names, paths, `key=value`, {{secret:…}}, [n], JSON-ish tokens: must survive translation. */
  const tokens = (x: string) =>
    [...new Set(x.match(/\{\{secret:[A-Za-z0-9_]*\}\}|\[n\]|[A-Za-z_][\w./*=|'-]*[\w*]|\{[\w$]+\}/g) ?? [])].filter((t) => /[_=./{[|]|^[a-z]+[A-Z]/.test(t));
  it("en has every zh-TW prompt id with the same placeholders and technical tokens", () => {
    expect(Object.keys(promptsEn).sort()).toEqual(Object.keys(promptsZhTW).sort());
    for (const [id, zh] of Object.entries(promptsZhTW) as [keyof typeof promptsZhTW, string][]) {
      const en = promptsEn[id];
      expect([id, placeholders(en)]).toEqual([id, placeholders(zh)]);
      expect([id, tokens(zh).filter((t) => !en.includes(t))]).toEqual([id, []]);
      expect([id, /\p{Script=Han}/u.test(en)]).toEqual([id, false]);
    }
  });
});

describe("model-facing text", () => {
  const zh = new Harness({ guardsOff: true, deps: { s3Fetch: new S3Mock().fetch } });
  const en = new Harness({ guardsOff: true, deps: { s3Fetch: new S3Mock().fetch } });
  let zhBodies: any[] = [];
  let enBodies: any[] = [];
  beforeAll(async () => {
    await zh.setup();
    await en.setup();
    zhBodies = (await runScenario(zh)) as any[];
    if (process.env.PROMPT_SNAPSHOT_OUT) writeFileSync(process.env.PROMPT_SNAPSHOT_OUT, JSON.stringify(zhBodies, null, 1));
    expect((await en.client().req("PUT", "/settings/locale", { locale: "en" })).status).toBe(200);
    enBodies = (await runScenario(en)) as any[];
    if (process.env.PROMPT_SNAPSHOT_OUT_EN) writeFileSync(process.env.PROMPT_SNAPSHOT_OUT_EN, JSON.stringify(enBodies, null, 1));
  }, 60_000);
  afterAll(async () => {
    await zh.teardown();
    await en.teardown();
  });

  it("zh-TW requests are identical to main except tool definitions and skill text", () => {
    const main = JSON.parse(readFileSync(FIXTURE, "utf8"));
    expect(zhBodies.length).toBe(main.length);
    for (let i = 0; i < main.length; i++) {
      const a = main[i];
      const b = zhBodies[i];
      // tool definitions: main's names, order and schema keys; English descriptions (the same as the en run's)
      expect(b.tools.map((t: any) => t.function.name)).toEqual(a.tools.map((t: any) => t.function.name));
      expect(shape(b.tools)).toEqual(schemaAdditions(shape(a.tools), shape(b.tools)));
      expect(b.tools).toEqual(enBodies[i].tools);
      for (const t of b.tools) {
        expect([t.function.name, HAN.test(JSON.stringify(t.function.description)), HAN.test(JSON.stringify(t.function.parameters))]).toEqual([t.function.name, false, false]);
        expect(t.function.description).not.toBe(a.tools.find((x: any) => x.function.name === t.function.name).function.description);
      }
      // everything else (system prompt, messages, tool results, request fields): main's bytes, skill text in English
      const rest = (x: any) => JSON.stringify({ ...x, tools: undefined });
      expect(rest(b)).toBe(projectFilesRule(assistantNameRule(replyLanguageLine(skillTextToEnglish(rest(a))))));
    }
    const sys = zhBodies[0].messages[0].content as string;
    expect(sys).toContain("你是 EdgeMind");
    expect(sys).toContain("# Project files\nThis conversation belongs to a project."); // English in every locale
    expect(sys).toContain("# Available Skills\nWhen the task matches");
    expect(sys).not.toContain("可用的 Skills");
  });

  it("en requests keep tool names, schemas and message structure", () => {
    expect(enBodies.length).toBe(zhBodies.length);
    for (let i = 0; i < zhBodies.length; i++) {
      const a = zhBodies[i];
      const b = enBodies[i];
      expect(b.tools.map((t: any) => t.function.name)).toEqual(a.tools.map((t: any) => t.function.name));
      expect(shape(b.tools)).toEqual(shape(a.tools));
      expect(skeleton(b)).toEqual(skeleton(a));
      expect(Object.keys(b).sort()).toEqual(Object.keys(a).sort());
    }
  });

  it("en requests are English except the user's own text", () => {
    const strip = (s: string) => USER_TEXT.reduce((x, u) => x.split(u).join(""), s).replace(/整理|好的|了解/g, "");
    for (const b of enBodies) {
      for (const t of b.tools) {
        expect([t.function.name, HAN.test(JSON.stringify(t.function.description))]).toEqual([t.function.name, false]);
        expect([t.function.name, HAN.test(JSON.stringify(t.function.parameters))]).toEqual([t.function.name, false]);
      }
      for (const m of b.messages) {
        const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
        expect([m.role, strip(text).match(/.{0,20}\p{Script=Han}.{0,20}/u)?.[0] ?? null]).toEqual([m.role, null]);
      }
    }
    const system = enBodies[0].messages[0].content as string;
    expect(system).toContain("You are EdgeMind");
    expect(system).toContain("# Secrets");
    expect(system).toContain(USER_TEXT[1]); // project instructions untouched
    expect(enBodies[enBodies.length - 1].messages[0].content).toContain("Read-only (Plan)");
  });
});
