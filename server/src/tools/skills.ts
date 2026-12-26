/**
 * Skills with progressive disclosure: the system prompt lists only name + description of the skills available
 * to the conversation; skill_load [read] returns the full SKILL.md (and, on request, any bundled file);
 * skill_write [write] lets the model create or update a skill (permission-gated, targets `skills/{name}/{path}`).
 *
 * Active skills: loading a SKILL.md with skill_load makes the skill active in the conversation
 * (`conversations.active_skills`), and skills with `always_load` are active in every conversation. The SKILL.md of
 * every active skill that is still enabled and allowed in the project is injected into the system prompt on every
 * step ("# Active Skills", activeSkillsSection), so it outlives compaction and later runs. Skill text is English.
 */
import { asc, eq } from "drizzle-orm";
import type { Database } from "../db/client";
import { conversations, projects, skills } from "../db/schema";
import type { S3 } from "../storage/s3";
import type { Tool, ToolContext } from "../agent/tools";
import { isTextMime } from "../storage/files";
import { decodeUtf8Window } from "../storage/files";
import { parseSkillMd } from "../skills/frontmatter";
import { SKILL_MD, SkillConflict, SkillStore, type SkillRow } from "../skills/store";
import { englishBuiltinDescription, ensureBuiltinSkills, servedSkillFile } from "../skills/builtin";
import { LocalizedError, lmsg, pt, pz, SKILL_LOCALE, type Locale } from "../i18n";

const MAX_CHARS = 40_000;
const enc = new TextEncoder();

async function storeOf(ctx: ToolContext): Promise<SkillStore> {
  if (!ctx.storage) throw new LocalizedError(lmsg("prompt.tools.skills.objectStorageIsNotConfigured"));
  const store = new SkillStore(ctx.database, ctx.storage.s3);
  await ensureBuiltinSkills(store);
  return store;
}

/** How bundled scripts can be run (M11a). */
export const SCRIPT_NOTE =
  pz("prompt.tools.skills.attachedFilesCanBeRead");

/** Exact name, then case-insensitive, then a namespaced name from another agent ("superpowers:brainstorming" → "brainstorming"). */
export function matchSkillName<T extends { name: string }>(all: T[], name: string): T | undefined {
  const find = (n: string) => all.find((s) => s.name === n) ?? all.find((s) => s.name.toLowerCase() === n.toLowerCase());
  const hit = find(name);
  if (hit || !name.includes(":")) return hit;
  const bare = name.slice(name.lastIndexOf(":") + 1).trim();
  return bare ? find(bare) : undefined;
}

async function findAvailable(store: SkillStore, ctx: ToolContext, name: string): Promise<SkillRow> {
  const all = await store.available(ctx.projectId);
  const r = matchSkillName(all, name);
  if (!r) throw new LocalizedError(lmsg("prompt.tools.skills.noUsableSkillAvailable", { name, all: all.map((s) => s.name).join(pt(ctx.locale, "prompt.common.sep")) || pt(ctx.locale, "prompt.common.none") }));
  return r;
}

function windowText(bytes: Uint8Array, offset: number): { text: string; nextOffset: number | null; totalBytes: number } {
  const start = Math.max(0, Math.min(offset, bytes.length));
  const slice = bytes.subarray(start, start + MAX_CHARS * 3);
  const last = start + slice.length >= bytes.length;
  const w = decodeUtf8Window(slice, last);
  let text = w.text;
  let used = w.used;
  if (text.length > MAX_CHARS) {
    text = text.slice(0, MAX_CHARS);
    used = w.skipped + enc.encode(text).length;
  }
  const next = start + used;
  return { text, nextOffset: next < bytes.length ? next : null, totalBytes: bytes.length };
}

export const skillLoadTool: Tool = {
  name: "skill_load",
  description:
    pz("prompt.tools.skills.loadASkillSFull"),
  risk: "read",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: pz("prompt.tools.skills.skillName") },
      path: { type: "string", description: pz("prompt.tools.skills.pathOfTheAttachedFile") },
      offset: { type: "integer", minimum: 0, description: pz("prompt.tools.skills.byteOffsetToContinueReading") },
    },
    required: ["name"],
  },
  targets: () => ({}),
  async execute(args, ctx) {
    const store = await storeOf(ctx);
    const r = await findAvailable(store, ctx, String(args?.name ?? "").trim());
    const path = typeof args?.path === "string" && args.path.trim() ? args.path.trim().replace(/^\.\//, "") : SKILL_MD;
    const offset = Number.isInteger(args?.offset) ? args.offset : 0;
    const meta = r.files.find((f) => f.path === path);
    if (!meta) throw new LocalizedError(lmsg("prompt.tools.skills.skillHasNoFileFiles", { name: r.name, path, path3: r.files.map((f) => f.path).join(pt(ctx.locale, "prompt.common.sep")) }));
    if (!isTextMime(meta.mime, path)) return { name: r.name, path, mime: meta.mime, size: meta.size, note: pt(ctx.locale, "prompt.tools.skills.thisIsABinaryFile") };
    const bytes = servedSkillFile(r, path, await store.readFile(r, path));
    const w = windowText(bytes, offset);
    if (path !== SKILL_MD) return { name: r.name, path, content: w.text, nextOffset: w.nextOffset, totalBytes: w.totalBytes };
    const body = offset === 0 ? parseSkillMd(w.text).body : w.text;
    const files = r.files.filter((f) => f.path !== SKILL_MD).map((f) => ({ path: f.path, size: f.size }));
    // Loading SKILL.md (from the start) activates the skill in this conversation; a sub-agent's load only reads it.
    if (offset === 0 && !ctx.subagent) {
      const wasActive = (await activateSkill(ctx.database, ctx.conversationId, r)) || r.alwaysLoad;
      if (wasActive) {
        // already active: the full text is in the system prompt ("# Active Skills") unless the size cap left it out
        const sel = await selectActiveSkills(ctx.database, ctx.storage?.s3, ctx.conversationId, ctx.projectId);
        if (sel.included.some((x) => x.id === r.id && !x.truncated)) {
          return { name: r.name, active: true, files, note: pt(SKILL_LOCALE, "prompt.tools.skills.skillAlreadyActive") };
        }
      }
      return {
        name: r.name,
        description: englishBuiltinDescription(r.name, r.description),
        instructions: body,
        nextOffset: w.nextOffset,
        files,
        active: true,
        note: `${pt(SKILL_LOCALE, "prompt.tools.skills.skillActivated")} ${pt(SKILL_LOCALE, "prompt.tools.skills.attachedFilesCanBeRead")}`,
      };
    }
    return {
      name: r.name,
      description: englishBuiltinDescription(r.name, r.description),
      instructions: body,
      nextOffset: w.nextOffset,
      files,
      note: SCRIPT_NOTE,
    };
  },
};

export const skillWriteTool: Tool = {
  name: "skill_write",
  description:
    pz("prompt.tools.skills.createOrModifyASkill"),
  risk: "write",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: pz("prompt.tools.skills.skillNameForANew") },
      path: { type: "string", description: pz("prompt.tools.skills.filePathDefaultSkillMd") },
      content: { type: "string", description: pz("prompt.tools.skills.fullFileContentOverwritesThe") },
    },
    required: ["name", "content"],
  },
  targets: (args: any) => ({ paths: [`skills/${String(args?.name ?? "")}/${typeof args?.path === "string" && args.path ? args.path : SKILL_MD}`] }),
  async execute(args, ctx) {
    const store = await storeOf(ctx);
    const name = String(args?.name ?? "").trim();
    const path = typeof args?.path === "string" && args.path.trim() ? args.path.trim().replace(/^\.\//, "") : SKILL_MD;
    if (typeof args?.content !== "string") throw new LocalizedError(lmsg("prompt.tools.skills.contentMustBeAString"));
    const data = enc.encode(args.content);
    const existing = await store.byName(name);
    try {
      if (!existing) {
        if (path !== SKILL_MD) throw new LocalizedError(lmsg("prompt.tools.skills.skillDoesnTExistWrite", { name }));
        const parsed = parseSkillMd(args.content);
        const fm = parsed.frontmatter;
        if (parsed.hasFrontmatter && fm.name !== name) throw new LocalizedError(lmsg("prompt.tools.skills.theNameInSkillMd", { fm: String(fm.name ?? ""), name }));
        const { row } = await store.saveFolder(new Map([[SKILL_MD, data]]), { source: "model", strict: true });
        return { ok: true, created: true, name: row.name, files: row.files.map((f) => f.path), note: pt(ctx.locale, "prompt.tools.skills.theNewSkillHasBeen") };
      }
      const row = await store.writeFile(existing, path, data, "model");
      return { ok: true, created: false, name: row.name, path, files: row.files.map((f) => f.path) };
    } catch (e) {
      if (e instanceof SkillConflict) throw new Error(e.message);
      throw e;
    }
  },
};

export const skillTools: Tool[] = [skillLoadTool, skillWriteTool];

// ---------------------------------------------------------------- active skills

export type ActiveSkillRef = { id: string; name: string; at: string };

/** Total characters of SKILL.md text injected under "# Active Skills" (always-load skills first, then newest loaded). */
export const ACTIVE_SKILLS_MAX_CHARS = 40_000;

/**
 * Marks `r` active in the conversation (appended, or moved to the end = newest). Returns whether it was already active.
 * Atomic per statement, so parallel loads in one step don't drop each other.
 */
export async function activateSkill(database: Database, conversationId: string, r: Pick<SkillRow, "id" | "name">): Promise<boolean> {
  const [c] = await database.db.select({ a: conversations.activeSkills }).from(conversations).where(eq(conversations.id, conversationId)).limit(1);
  if (!c) return false;
  const list = Array.isArray(c.a) ? c.a : [];
  const was = list.some((x) => x.id === r.id);
  const ref: ActiveSkillRef = { id: r.id, name: r.name, at: new Date().toISOString() };
  await database.query(
    `UPDATE conversations SET active_skills =
       COALESCE((SELECT jsonb_agg(e ORDER BY o) FROM jsonb_array_elements(COALESCE(active_skills, '[]'::jsonb)) WITH ORDINALITY AS x(e, o) WHERE e->>'id' <> $1), '[]'::jsonb)
       || jsonb_build_array($2::jsonb)
     WHERE id = $3`,
    [r.id, JSON.stringify(ref), conversationId],
  );
  return was;
}

/** Skill ids a project allows (`projects.enabledSkills`); null = every enabled skill. */
async function allowedSkillIds(database: Database, projectId: string | null): Promise<string[] | null> {
  if (!projectId) return null;
  const [p] = await database.db.select({ s: projects.enabledSkills }).from(projects).where(eq(projects.id, projectId)).limit(1);
  return Array.isArray(p?.s) ? p.s : null;
}

/** SKILL.md bodies by `${id}:${updatedAt}` (an edit changes updatedAt, so a stale body is never served). */
const bodyCache = new Map<string, string>();
async function skillBody(s3: S3, database: Database, r: SkillRow): Promise<string> {
  const key = `${r.id}:${r.updatedAt.getTime()}`;
  const hit = bodyCache.get(key);
  if (hit !== undefined) return hit;
  const store = new SkillStore(database, s3);
  const bytes = servedSkillFile(r, SKILL_MD, await store.readFile(r, SKILL_MD));
  const body = parseSkillMd(new TextDecoder().decode(bytes)).body.trim();
  if (bodyCache.size >= 100) bodyCache.delete(bodyCache.keys().next().value!);
  bodyCache.set(key, body);
  return body;
}

export interface ActiveSkillsSelection {
  /** In prompt order: always-load skills (by name), then loaded skills oldest first. */
  included: { id: string; name: string; text: string; truncated: boolean }[];
  /** Left out by the size cap. */
  dropped: string[];
}

/**
 * The active skills of a conversation that are still enabled and allowed in its project, with their SKILL.md bodies,
 * within ACTIVE_SKILLS_MAX_CHARS: always-load skills get the budget first, then loaded skills newest first; a skill
 * that doesn't fit is left out whole (only a lone first skill that is larger than the cap is truncated).
 */
export async function selectActiveSkills(database: Database, s3: S3 | undefined, conversationId: string, projectId: string | null, maxChars = ACTIVE_SKILLS_MAX_CHARS): Promise<ActiveSkillsSelection> {
  const none: ActiveSkillsSelection = { included: [], dropped: [] };
  if (!s3) return none;
  const [conv] = await database.db.select({ a: conversations.activeSkills }).from(conversations).where(eq(conversations.id, conversationId)).limit(1);
  const refs = Array.isArray(conv?.a) ? conv.a : [];
  const allowed = await allowedSkillIds(database, projectId);
  const rows = (await database.db.select().from(skills).orderBy(asc(skills.name))).filter((r) => r.enabled && (allowed === null || allowed.includes(r.id)));
  const always = rows.filter((r) => r.alwaysLoad);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const loaded = refs.map((x) => byId.get(x.id)).filter((r): r is SkillRow => !!r && !r.alwaysLoad);
  if (!always.length && !loaded.length) return none;

  const priority = [...always, ...[...loaded].reverse()];
  const picked = new Map<string, { text: string; truncated: boolean }>();
  const dropped: string[] = [];
  let used = 0;
  for (const r of priority) {
    let body: string;
    try {
      body = await skillBody(s3, database, r);
    } catch {
      continue; // file missing in storage: nothing to inject
    }
    if (used + body.length <= maxChars) {
      picked.set(r.id, { text: body, truncated: false });
      used += body.length;
    } else if (!picked.size) {
      picked.set(r.id, { text: body.slice(0, maxChars), truncated: true });
      used = maxChars;
    } else dropped.push(r.name);
  }
  const order = [...always, ...loaded].filter((r) => picked.has(r.id));
  return { included: order.map((r) => ({ id: r.id, name: r.name, ...picked.get(r.id)! })), dropped };
}

/** The "# Active Skills" system-prompt section (English in every locale), or "" when nothing is active. */
export async function activeSkillsSection(database: Database, s3: S3 | undefined, conversationId: string, projectId: string | null): Promise<string> {
  const sel = await selectActiveSkills(database, s3, conversationId, projectId);
  if (!sel.included.length) return "";
  const max = ACTIVE_SKILLS_MAX_CHARS;
  const parts = sel.included.map((x) => {
    const text = pt(SKILL_LOCALE, "prompt.tools.skills.activeSkillHeading", { name: x.name, instructions: x.text });
    return x.truncated ? `${text}\n${pt(SKILL_LOCALE, "prompt.tools.skills.activeSkillTruncated", { name: x.name, max })}` : text;
  });
  if (sel.dropped.length) parts.push(pt(SKILL_LOCALE, "prompt.tools.skills.activeSkillsOmitted", { names: sel.dropped.join(", "), max }));
  return pt(SKILL_LOCALE, "prompt.agent.context.activeSkills", { skills: parts.join("\n\n") });
}

/**
 * System-prompt section: names + descriptions only (progressive disclosure). Skill text is English whatever the run
 * locale (docs/i18n.md → Skills): the section text is rendered in English, and an untouched old zh-TW built-in
 * description is replaced by the English one. User skills' descriptions are passed through as written.
 */
export async function skillsSection(database: Database, projectId: string | null, _locale?: Locale): Promise<string> {
  const allowed = await allowedSkillIds(database, projectId);
  const rows = (await database.db.select({ id: skills.id, name: skills.name, description: skills.description, enabled: skills.enabled }).from(skills).orderBy(asc(skills.name)))
    .filter((r) => r.enabled && (allowed === null || allowed.includes(r.id)));
  if (!rows.length) return "";
  const lines = rows.slice(0, 100).map((r) => pt(SKILL_LOCALE, "prompt.common.sep2", { name: r.name, description: englishBuiltinDescription(r.name, r.description).replace(/\s+/g, " ").slice(0, 300) }));
  return pt(SKILL_LOCALE, "prompt.tools.skills.whenTheTaskMatchesThe", { lines: lines.join("\n") });
}
