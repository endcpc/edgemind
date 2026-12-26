/**
 * Task planning and agent guards (0.3.0). Everything here is checked by the agent loop (agent/loop.ts) BEFORE the
 * permission gate, in ONE fixed precedence order per tool call, so two guards never ask for contradictory things:
 *
 *   0. availability (unknown tool, tool disabled for the project, malformed arguments): unchanged from 0.2.0
 *   1. ask_user, todo: never blocked by any guard
 *   2. plan gate: a state-changing call needs a plan written (or an earlier unfinished plan confirmed) with todo in this run
 *   3. plan review hold (setting planApproval): state-changing calls wait while the first plan is under review
 *   4. file guards: read-before-overwrite / -edit and the truncation guard, reported as ONE combined error
 *   5. repeated failures: the same call failing 3 times, or the same tool failing with the same error 3 times in a row
 *   6. permission gate (allow / ask / deny), unchanged
 *
 * The first step that refuses a call answers it with an English tool error; later steps are not consulted. Guard
 * refusals and permission denials never count as failures for step 5.
 *
 * At the end of a run, open plan items, unverified code / config changes and the project file-sync reminder are merged
 * into ONE run notice with ONE shared budget (MAX_RUN_NOTICES per run), only while the step cap leaves a step. The
 * file-sync reminder alone still produces the exact 0.2.0 notice. Once the budget is used up, a summary of what was left
 * open is shown in the chat and never sent to the model.
 *
 * A guard whose demanded action can't be taken in this run (plan permission mode, todo / file_read disabled or denied by
 * a permission rule, no project) switches itself off for that run (see resolveRunGuards), so no combination of settings
 * can deadlock a run. See docs/configuration.md → Planning and guards.
 */
import { eq } from "drizzle-orm";
import type { GuardSettings, PermissionMode, TaskPlanning } from "../../../shared/src/index";
import type { Database } from "../db/client";
import { conversations, projects } from "../db/schema";
import { getGuards, getPlanApproval, getTaskPlanning, isTaskPlanning } from "../lib/settings";
import { normalizePath, type FileStore } from "../storage/files";
import { readTodos, todoWrites, type TodoItem } from "../tools/misc";
import { AGENT_RULES_LOCALE, pt } from "../i18n";
import { loadBranch } from "./context";
import type { PendingTools } from "./store";
import type { Tool, ToolRegistry } from "./tools";

/** End-of-run notices per run, shared by every reason (plan items, verification, file sync). */
export const MAX_RUN_NOTICES = 2;
/** Same call (tool + arguments) failing this many times is blocked; same tool + same error this many times in a row too. */
export const MAX_REPEATED_FAILURES = 3;
/** Truncation guard: files above this size may not shrink below half without allowShrink + reason. */
export const SHRINK_MIN_BYTES = 2048;

/** Tools no guard ever blocks (step 1) and that never count for the repeated-failure guard. */
const NEVER_BLOCKED = new Set(["todo", "ask_user"]);
const NO_FAILURE_BLOCK = new Set(["todo", "ask_user", "file_read", "file_list"]);

/** Per-run guard state, kept in the checkpoint (survives segments, approvals and 繼續執行). */
export interface GuardState {
  /** This run wrote a plan with todo (or confirmed an earlier one by sending it again / updating it). */
  planned?: boolean;
  /** Plan review: `pending` while the first plan waits for the user, `approved` once approved (asked at most once). */
  review?: "pending" | "approved";
  /** todo call whose result is held back until the review is decided, and that result. */
  reviewCallId?: string;
  reviewResult?: unknown;
  /** Failure count per call key (tool + arguments). */
  fails?: Record<string, number>;
  /** Consecutive failures of one tool with one error (reset by any success). */
  streak?: { tool: string; error: string; count: number };
  /** Code / config files changed by this run and not verified since. */
  unverified?: string[];
  /** End-of-run notices used (shared budget). */
  notices?: number;
  /** The "left open" summary was already shown. */
  summarized?: boolean;
}

/** Effective guard configuration of one run (settings after the per-run switch-offs). */
export interface RunGuards {
  planning: TaskPlanning;
  approval: boolean;
  readBeforeWrite: boolean;
  truncation: boolean;
  repeatedFailures: boolean;
  verifyChanges: boolean;
  /** End-of-run reminder about open plan items (needs todo). */
  planReminder: boolean;
}

export const GUARDS_DISABLED: RunGuards = { planning: "off", approval: false, readBeforeWrite: false, truncation: false, repeatedFailures: false, verifyChanges: false, planReminder: false };

/** Settings in effect for a conversation: global settings + the project's task planning override. */
export async function loadGuardSettings(database: Database, projectId: string | null): Promise<{ planning: TaskPlanning; approval: boolean; guards: GuardSettings }> {
  let planning = await getTaskPlanning(database);
  if (projectId) {
    const [p] = await database.db.select({ tp: projects.taskPlanning }).from(projects).where(eq(projects.id, projectId)).limit(1);
    if (isTaskPlanning(p?.tp)) planning = p.tp;
  }
  return { planning, approval: await getPlanApproval(database), guards: await getGuards(database) };
}

export interface RunFacts {
  mode: PermissionMode;
  projectId: string | null;
  /** Interactive turn (web chat): only these may pause for a plan review. */
  interactive: boolean;
  /** The tool can be called in this run (offered, enabled for the project, not denied by a permission rule). */
  usable(name: string): boolean;
}

/**
 * Switch off every guard whose demanded action can't be taken in this run:
 *  - plan permission mode: nothing can change state → plan gate, review, file guards and verification off
 *  - todo unusable → plan gate, review and the plan reminder off
 *  - file_read unusable or no project → read-before-write and verification off; no project → truncation off too
 *  - not interactive (scheduled / console / API runs) → never pauses for a review
 */
export function resolveRunGuards(s: { planning: TaskPlanning; approval: boolean; guards: GuardSettings }, f: RunFacts): RunGuards {
  const readOnly = f.mode === "plan";
  const todo = f.usable("todo");
  const fileRead = !!f.projectId && f.usable("file_read");
  const planning: TaskPlanning = readOnly || !todo ? "off" : s.planning;
  return {
    planning,
    approval: planning !== "off" && s.approval && f.interactive,
    readBeforeWrite: s.guards.readBeforeWrite && !readOnly && fileRead,
    truncation: s.guards.truncation && !readOnly && !!f.projectId,
    repeatedFailures: s.guards.repeatedFailures,
    verifyChanges: s.guards.verifyChanges && !readOnly && fileRead,
    planReminder: planning !== "off",
  };
}

// ---------------- step 2 / 3: plan gate ----------------

/** Whether this call needs a plan under the run's planning setting. */
export function needsPlan(g: RunGuards, tool: Tool, args: unknown): boolean {
  if (g.planning === "off" || NEVER_BLOCKED.has(tool.name) || tool.interactive) return false;
  let gated = false;
  try {
    gated = !!(tool.planGate?.(args) || tool.clientSide?.(args));
  } catch {
    gated = true;
  }
  if (g.planning === "always") return gated || tool.risk !== "read";
  return gated;
}

const R = (id: Parameters<typeof pt>[1], params?: Record<string, unknown>) => pt(AGENT_RULES_LOCALE, id, params);

export function planGateError(name: string, earlierPlan: boolean): string {
  return earlierPlan ? R("prompt.agent.guards.planGateEarlier", { name }) : R("prompt.agent.guards.planGate", { name });
}

export function planChangesResult(base: unknown, changes: string): unknown {
  const r = base && typeof base === "object" ? base : {};
  return { ...r, approved: false, changesRequested: changes, note: R("prompt.agent.guards.planChanges") };
}

export function planApprovedResult(base: unknown): unknown {
  const r = base && typeof base === "object" ? base : {};
  return { ...r, approved: true, note: R("prompt.agent.guards.planApproved") };
}

export const heldCallError = () => R("prompt.agent.guards.heldForReview");

// ---------------- step 4: file guards ----------------

/** Placeholder lines standing in for real content ("// ... rest unchanged", "# ... existing code ..."). */
const PLACEHOLDER = [
  /^\s*(?:\/\/+|#+|\/\*+|\*|<!--|--|;+|%|')?\s*(?:\.{3,}|…)\s*\(?\s*(?:the\s+)?(?:rest|remaining|existing|previous|other|unchanged|same|omitted|more|etc)\b/i,
  /^\s*(?:\/\/+|#+|\/\*+|\*|<!--|--|;+)\s*(?:the\s+)?(?:rest of|remaining|existing|other|previous)\b.*\b(?:unchanged|same|omitted|as before|here|code|content|file|methods|functions)\b/i,
  /^\s*(?:\/\/+|#+|\/\*+|<!--)\s*(?:\.{3,}|…)\s*(?:\*\/|-->)?\s*$/,
];

/** First placeholder line of `text` that doesn't also appear in `before` (so existing content never trips it). */
export function placeholderLine(text: string, before = ""): string | null {
  const had = new Set(before.split(/\r?\n/).map((l) => l.trim()));
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || had.has(line.trim())) continue;
    if (PLACEHOLDER.some((re) => re.test(line))) return line.trim().slice(0, 120);
  }
  return null;
}

const enc = new TextEncoder();
const byteLen = (s: string) => enc.encode(s).length;

/** Paths the model read or wrote (successfully) along the uncompacted part of the branch. */
export async function seenPaths(database: Database, conversationId: string, leafId: string): Promise<Set<string>> {
  const [conv] = await database.db.select({ upTo: conversations.summaryUpTo }).from(conversations).where(eq(conversations.id, conversationId)).limit(1);
  const branch = await loadBranch(database, conversationId, leafId);
  const cut = conv?.upTo ? branch.findIndex((m) => m.id === conv.upTo) + 1 : 0;
  const calls = new Map<string, string>();
  const out = new Set<string>();
  for (const m of cut > 0 ? branch.slice(cut) : branch) {
    for (const p of m.parts) {
      if (p.type === "tool_call" && ["file_read", "file_write", "file_edit"].includes(p.name)) {
        const path = (p.args as any)?.path;
        if (typeof path === "string") calls.set(p.id, path);
      } else if (p.type === "tool_result" && !p.isError && calls.has(p.callId)) {
        try {
          out.add(normalizePath(calls.get(p.callId)!));
        } catch {
          /* malformed path */
        }
      }
    }
  }
  return out;
}

export interface FileGuardInput {
  g: RunGuards;
  call: { name: string; args: any };
  projectId: string | null;
  storage?: FileStore;
  /** Lazily computed read / write history (seenPaths). */
  seen(): Promise<Set<string>>;
}

/** Step 4: read-before-overwrite / -edit and truncation, one combined English error (or null). */
export async function fileGuardError(i: FileGuardInput): Promise<string | null> {
  const { g, call } = i;
  if (call.name !== "file_write" && call.name !== "file_edit") return null;
  if (!g.readBeforeWrite && !g.truncation) return null;
  if (!i.projectId || !i.storage) return null;
  const args = call.args ?? {};
  if (call.name === "file_write" && args.mode === "append") return null;
  let path: string;
  try {
    path = normalizePath(args.path);
  } catch {
    return null; // the tool itself reports the bad path
  }
  const row = await i.storage.find(i.projectId, path).catch(() => null);
  if (!row || row.status !== "ready") return null; // new file: nothing to overwrite
  const problems: string[] = [];
  if (g.readBeforeWrite && !(await i.seen()).has(path)) problems.push(R("prompt.agent.guards.readFirst", { name: call.name, path }));
  if (g.truncation) {
    const allowed = args.allowShrink === true && typeof args.reason === "string" && args.reason.trim().length > 0;
    if (!allowed) {
      let before = "";
      let after: string | null = null;
      try {
        if (row.size <= 1024 * 1024) before = new TextDecoder().decode(await i.storage.readBytes(row));
      } catch {
        before = "";
      }
      if (call.name === "file_write") after = String(args.content ?? "");
      else if (before && typeof args.old_string === "string" && args.old_string && before.includes(args.old_string)) {
        const newS = String(args.new_string ?? "");
        after = args.replace_all ? before.split(args.old_string).join(newS) : before.replace(args.old_string, () => newS);
      }
      const placeholder = placeholderLine(call.name === "file_write" ? String(args.content ?? "") : String(args.new_string ?? ""), before);
      const newSize = after !== null ? byteLen(after) : null;
      const shrunk = newSize !== null && row.size > SHRINK_MIN_BYTES && newSize < row.size / 2;
      if (shrunk) problems.push(R("prompt.agent.guards.shrink", { name: call.name, path, from: row.size, to: newSize }));
      if (placeholder) problems.push(R("prompt.agent.guards.placeholder", { line: placeholder }));
      if (shrunk || placeholder) problems.push(R("prompt.agent.guards.shrinkHow"));
    }
  }
  if (!problems.length) return null;
  return R("prompt.agent.guards.fileBlocked", { path, problems: problems.join("\n") });
}

// ---------------- step 5: repeated failures ----------------

const stable = (v: unknown): string => {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stable((v as any)[k])}`).join(",")}}`;
};
/** FNV-1a (32-bit) of a string, hex: keeps the checkpoint small however big the arguments are. */
function fnv(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}
export const callKey = (name: string, args: unknown) => `${name}:${fnv(stable(args))}:${stable(args).length}`;
const errKey = (r: unknown) => (typeof r === "string" ? r : stable(r)).slice(0, 300);

export function failureBlockError(g: RunGuards, s: GuardState, call: { name: string; args: unknown }): string | null {
  if (!g.repeatedFailures || NO_FAILURE_BLOCK.has(call.name)) return null;
  const n = s.fails?.[callKey(call.name, call.args)] ?? 0;
  if (n >= MAX_REPEATED_FAILURES) return R("prompt.agent.guards.sameCallFailed", { name: call.name, n });
  if (s.streak && s.streak.tool === call.name && s.streak.count >= MAX_REPEATED_FAILURES) {
    return R("prompt.agent.guards.sameErrorFailed", { name: call.name, n: s.streak.count, error: s.streak.error.slice(0, 200) });
  }
  return null;
}

// ---------------- guard (d): verify code / config changes ----------------

const CODE_EXT = /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|kts|scala|swift|c|cc|cpp|cxx|h|hpp|cs|php|lua|pl|r|sh|bash|zsh|ps1|bat|sql|html?|css|scss|sass|less|vue|svelte|astro|json|jsonc|ya?ml|toml|ini|cfg|conf|env|xml|gradle|tf|proto|graphql|gql)$/i;
const CODE_NAMES = /(?:^|\/)(?:Dockerfile|Makefile|Procfile|Gemfile|Rakefile|\.env(?:\.[\w.-]+)?|\.\w+rc)$/;
export const isCodeOrConfig = (path: string) => CODE_EXT.test(path) || CODE_NAMES.test(path);

/** A successful call that verifies everything changed so far (runs or calls the code / service). */
const verifiesAll = (name: string) => name === "code_run" || name === "http_request" || name.startsWith("mcp__");

/**
 * Bookkeeping after a finished tool batch: plan written, failure counts / streak, unverified files. Calls in one batch
 * run in parallel, so a verification in the same batch as a change does not count for it (verifications first).
 */
export function recordBatch(s: GuardState, p: PendingTools, registry: ToolRegistry, refused: Set<string>): GuardState {
  const next: GuardState = { ...s, fails: { ...(s.fails ?? {}) }, unverified: [...(s.unverified ?? [])] };
  const ok = (id: string) => !!p.results[id] && !p.results[id].isError;
  // verifications first (they ran alongside this batch's changes, so they only cover earlier ones)
  for (const c of p.calls) {
    if (!ok(c.id)) continue;
    if (verifiesAll(c.name)) next.unverified = [];
    else if (c.name === "file_read") {
      const path = normPath((c.args as any)?.path);
      if (path) next.unverified = next.unverified!.filter((x) => x !== path);
    }
  }
  for (const c of p.calls) {
    const r = p.results[c.id];
    if (!r) continue;
    if (c.name === "todo" && !r.isError && todoWrites(c.args)) next.planned = true;
    if (!r.isError) {
      next.streak = undefined;
      const path = normPath((c.args as any)?.path);
      if (path && (c.name === "file_write" || c.name === "file_edit") && isCodeOrConfig(path) && !next.unverified!.includes(path)) next.unverified!.push(path);
      if (path && c.name === "file_delete") next.unverified = next.unverified!.filter((x) => x !== path);
      continue;
    }
    if (refused.has(c.id) || !registry.get(c.name)) continue; // guard refusals / permission denials / unknown tools don't count
    const key = callKey(c.name, c.args);
    next.fails![key] = (next.fails![key] ?? 0) + 1;
    const err = errKey(r.result);
    next.streak = next.streak && next.streak.tool === c.name && next.streak.error === err ? { ...next.streak, count: next.streak.count + 1 } : { tool: c.name, error: err, count: 1 };
  }
  if (Object.keys(next.fails!).length > 200) next.fails = Object.fromEntries(Object.entries(next.fails!).slice(-200));
  next.unverified = next.unverified!.slice(0, 50);
  return next;
}

function normPath(v: unknown): string | null {
  if (typeof v !== "string") return null;
  try {
    return normalizePath(v);
  } catch {
    return null;
  }
}

// ---------------- system prompt ----------------

export async function conversationTodos(database: Database, conversationId: string): Promise<TodoItem[]> {
  const [c] = await database.db.select({ t: conversations.todos }).from(conversations).where(eq(conversations.id, conversationId)).limit(1);
  return readTodos(c?.t);
}

const MARK: Record<TodoItem["status"], string> = { pending: "[ ]", in_progress: "[~]", done: "[x]" };

/** "# Task planning" rule + "# Current plan" (while the plan has open items). English (AGENT_RULES_LOCALE). */
export function planningSections(g: RunGuards, todos: TodoItem[], s: GuardState, todoUsable: boolean): string[] {
  const out: string[] = [];
  if (g.planning !== "off") out.push(R(g.planning === "always" ? "prompt.agent.guards.ruleAlways" : "prompt.agent.guards.ruleAuto"));
  // planning off = the 0.2.0 prompt (no plan sections at all)
  if (g.planning !== "off" && todoUsable && todos.some((t) => t.status !== "done")) {
    const lines = todos.map((t, n) => `${n + 1}. ${MARK[t.status]} ${t.id ? `(${t.id}) ` : ""}${t.content}${t.status === "done" && t.verification ? ` — verified: ${t.verification}` : ""}`).join("\n");
    const note = !s.planned ? `\n${R("prompt.agent.guards.unconfirmedPlan")}` : "";
    out.push(R("prompt.agent.guards.currentPlan", { lines }) + note);
  }
  return out;
}

// ---------------- end-of-run check ----------------

export interface RunCheck {
  openItems: string[];
  unverified: string[];
  external: string[];
}

export const hasOpen = (c: RunCheck) => c.openItems.length + c.unverified.length + c.external.length > 0;

/** Model-facing text of the merged end-of-run notice (only called when it has more than the file-sync part). */
export function runCheckText(c: RunCheck): string {
  const items: string[] = [];
  if (c.openItems.length) items.push(R("prompt.agent.guards.checkOpenItems", { items: c.openItems.map((x) => `"${x}"`).join(", ") }));
  if (c.unverified.length) items.push(R("prompt.agent.guards.checkUnverified", { files: c.unverified.join(", ") }));
  if (c.external.length) items.push(R("prompt.agent.guards.checkFileSync", { tools: c.external.join(", ") }));
  return R("prompt.agent.guards.checkNotice", { items: items.map((x) => `- ${x}`).join("\n") });
}

/** Chat-only summary (never sent to the model) when the notice budget is used up. */
export function runSummaryText(c: RunCheck): string {
  const parts: string[] = [];
  if (c.openItems.length) parts.push(`open plan items: ${c.openItems.join("; ")}`);
  if (c.unverified.length) parts.push(`unverified changes: ${c.unverified.join(", ")}`);
  if (c.external.length) parts.push(`files possibly changed outside the project: ${c.external.join(", ")}`);
  return `[Run summary: left open — ${parts.join(" | ")}]`;
}
