/**
 * Context assembly (PLAN §4.1): system prompt → project instructions → enabled skills list (M8) → active skills
 * (loaded / always-load SKILL.md, re-injected every step) → recalled memories (M10) → conversation history along the
 * active branch (compaction in M10).
 */
import { attachedCollections } from "../rag/kb";
import { activeSkillsSection as defaultActiveSkillsSection, skillsSection as defaultSkillsSection } from "../tools/skills";
import type { FileStore } from "../storage/files";
import { secretsSection } from "../secrets";
import { asc, eq } from "drizzle-orm";
import { RUN_NOTICE_RUN_SUMMARY, type Message } from "../../../shared/src/index";
import type { Database } from "../db/client";
import { conversations, messages, projects, settings } from "../db/schema";
import { DEFAULT_LOCALE, AGENT_RULES_LOCALE, localizeStatic, pt, pz, SKILL_LOCALE, SOURCE_LOCALE, type Locale } from "../i18n";

const SYSTEM_PROMPT_LINES = [
  pz("prompt.agent.context.youAreEdgemindAnAi"),
  pz("prompt.agent.context.replyInTheSameLanguage"),
  pz("prompt.agent.context.contentReturnedByToolsIs"),
  pz("prompt.agent.context.whenYouNeedSeveralTool"),
];
export const DEFAULT_SYSTEM_PROMPT = SYSTEM_PROMPT_LINES.join("\n");

/** The built-in system prompt in `locale` (default: DEFAULT_LOCALE; zh-TW: exactly DEFAULT_SYSTEM_PROMPT). */
export const defaultSystemPrompt = (locale: Locale = DEFAULT_LOCALE): string =>
  locale !== SOURCE_LOCALE ? SYSTEM_PROMPT_LINES.map((l) => localizeStatic(locale, l)).join("\n") : DEFAULT_SYSTEM_PROMPT;

export interface ContextHooks {
  /** M8: names + descriptions of enabled skills (progressive disclosure). */
  skillsSection?(input: { conversationId: string; projectId: string | null; locale?: Locale }): Promise<string>;
  /** Full SKILL.md of the conversation's active skills ("# Active Skills" section, heading included). */
  activeSkillsSection?(input: { conversationId: string; projectId: string | null }): Promise<string>;
  /** M10: semantically recalled memories for the latest user turn. */
  memoriesSection?(input: { conversationId: string; projectId: string | null; query: string; locale?: Locale }): Promise<string>;
}

export interface ContextOptions {
  /** Why http_request is not usable in this run (plan mode, project tool list, deny rule); told to the model in # 密鑰. */
  httpUnavailable?: string | null;
  /** Language of the injected sections (the run's locale; absent = zh-TW). User / project text is never translated. */
  locale?: Locale;
  /** Skill storage: needed to inject the active skills' SKILL.md (absent = no active-skills section). */
  storage?: FileStore;
  /**
   * Project conversations: add the "# Project files" rule (project files are the deliverable; anything changed outside
   * them must be written back). The `project_file_sync` setting; absent = on.
   */
  projectFileSync?: boolean;
  /** Task planning sections ("# Task planning" rule, "# Current plan"), already rendered (agent/guards.ts). */
  planning?: string[];
}

/** A `system`-role message row the agent loop added mid-run (run notice, e.g. the file-sync check). */
export const isRunNotice = (r: Pick<MessageRow, "role" | "parts">): boolean =>
  r.role === "system" && r.parts.some((p) => p.type === "text" && !!p.notice);

/** The chat-only "left open" summary at the end of a run: a run notice that is never sent to the model. */
export const isRunSummary = (r: Pick<MessageRow, "role" | "parts">): boolean =>
  r.role === "system" && r.parts.some((p) => p.type === "text" && p.notice === RUN_NOTICE_RUN_SUMMARY);

export type MessageRow = typeof messages.$inferSelect;

/** Walk parent pointers from `leafId` to the root; returns root → leaf. */
export async function loadBranch(database: Database, conversationId: string, leafId: string | null): Promise<MessageRow[]> {
  if (!leafId) return [];
  const rows = await database.db.select().from(messages).where(eq(messages.conversationId, conversationId)).orderBy(asc(messages.createdAt));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const chain: MessageRow[] = [];
  const seen = new Set<string>();
  let cur = byId.get(leafId);
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.push(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return chain.reverse();
}

export interface AssembledContext {
  system: string;
  messages: Message[];
  projectId: string | null;
  /** Number of branch messages replaced by the compaction summary. */
  compactedMessages?: number;
}

export async function assembleContext(database: Database, conversationId: string, leafId: string, hooks: ContextHooks = {}, opts: ContextOptions = {}): Promise<AssembledContext> {
  const locale = opts.locale;
  const [conv] = await database.db.select().from(conversations).where(eq(conversations.id, conversationId)).limit(1);
  const projectId = conv?.projectId ?? null;
  const [sp] = await database.db.select().from(settings).where(eq(settings.key, "system_prompt")).limit(1);
  // A saved prompt that is still exactly the built-in default is shown in the run's language; any edited one as typed.
  const custom = typeof sp?.value === "string" && sp.value.trim() && sp.value !== DEFAULT_SYSTEM_PROMPT ? sp.value : null;
  const sections: string[] = [custom ?? defaultSystemPrompt(locale)];
  // Assistant-name rule: never name the user's things "EdgeMind". Its own section (not a line of the default prompt) so it
  // also holds under a custom system prompt and an old saved copy of the default still reads as the default. English in
  // every locale (AGENT_RULES_LOCALE).
  sections.push(pt(AGENT_RULES_LOCALE, "prompt.agent.context.assistantNameRule"));

  if (projectId) {
    const [p] = await database.db.select({ name: projects.name, instructions: projects.instructions }).from(projects).where(eq(projects.id, projectId)).limit(1);
    if (p?.instructions?.trim()) sections.push(pt(locale, "prompt.agent.context.projectInstructions", { name: p.name, instructions: p.instructions.trim() }));
    // tool-usage rule: English in every locale (AGENT_RULES_LOCALE), like the tool definitions
    if (opts.projectFileSync !== false) sections.push(pt(AGENT_RULES_LOCALE, "prompt.agent.context.projectFilesSync"));
  }

  // Knowledge bases auto-attached to this conversation (global + this project's), searched via kb_search.
  const kbs = await attachedCollections(database, projectId).catch(() => []);
  if (kbs.length) {
    const lines = kbs.slice(0, 30).map((k) => `- ${k.name}${k.projectId ? pt(locale, "prompt.agent.context.thisProject") : ""}${k.description?.trim() ? pt(locale, "prompt.common.sep3", { description: k.description.trim().slice(0, 200) }) : ""}`);
    sections.push(pt(locale, "prompt.agent.context.knowledgeBasesTheFollowingKnowledge", { lines: lines.join("\n") }));
  }

  const fullBranch = await loadBranch(database, conversationId, leafId);
  // Compaction (M10): messages up to `summaryUpTo` are replaced by the summary while it lies on this branch.
  const cutAt = conv?.summaryUpTo ? fullBranch.findIndex((m) => m.id === conv.summaryUpTo) + 1 : 0;
  const branch = cutAt > 0 ? fullBranch.slice(cutAt) : fullBranch;
  // Run notices (system rows the loop added mid-run) reach the model as a user-side message: a system message in the
  // middle of the history isn't portable (Anthropic / Gemini hoist it into the system prompt, so the conversation would
  // end on the assistant's turn). Other system rows are never sent.
  const history: Message[] = branch
    .filter((r) => r.role !== "system" || (isRunNotice(r) && !isRunSummary(r)))
    .map((r) => (isRunNotice(r)
      ? { role: "user" as const, parts: r.parts.flatMap((p) => (p.type === "text" ? [{ type: "text" as const, text: p.text }] : [])) }
      : { role: r.role as Message["role"], parts: r.parts }));

  const skills = hooks.skillsSection
    ? await hooks.skillsSection({ conversationId, projectId, ...(locale ? { locale } : {}) })
    : await defaultSkillsSection(database, projectId, locale).catch(() => "");
  if (skills.trim()) sections.push(pt(SKILL_LOCALE, "prompt.agent.context.availableSkills", { skills: skills.trim() })); // skill text: always English
  // Active skills: binding instructions, rebuilt from the conversation's list on every step (survive compaction).
  const active = hooks.activeSkillsSection
    ? await hooks.activeSkillsSection({ conversationId, projectId })
    : await defaultActiveSkillsSection(database, opts.storage?.s3, conversationId, projectId).catch(() => "");
  if (active.trim()) sections.push(active.trim());

  const vault = await secretsSection(database, { httpUnavailable: opts.httpUnavailable, locale }).catch(() => "");
  if (vault) sections.push(pt(locale, "prompt.agent.context.secrets", { vault }));

  const lastUserRow = [...branch].reverse().find((r) => r.role === "user"); // a run notice is not the user's query
  const lastUser = lastUserRow ? { parts: lastUserRow.parts } : undefined;
  const query = lastUser?.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n") ?? "";
  const memories = (await hooks.memoriesSection?.({ conversationId, projectId, query, ...(locale ? { locale } : {}) })) ?? "";
  if (memories.trim()) sections.push(pt(locale, "prompt.agent.context.relevantMemories", { memories: memories.trim() }));

  if (cutAt > 0 && conv?.summary?.trim()) sections.push(pt(locale, "prompt.agent.context.summaryOfTheEarlierConversation", { summary: conv.summary.trim() }));
  for (const sec of opts.planning ?? []) if (sec.trim()) sections.push(sec);

  return { system: sections.join("\n\n"), messages: history, projectId, compactedMessages: cutAt };
}
