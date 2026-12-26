/**
 * Agent loop (PLAN §4). A run executes in *segments*: each segment claims the run lease, works until it
 * finishes, needs an approval, is stopped, or exceeds its time budget, then checkpoints everything to the DB.
 *
 *  - soft budget (≈50s on Netlify): no new step starts after it → status `paused` + `continue` event; the
 *    client (or the background driver) starts the next segment. At least one model step runs per segment.
 *  - hard deadline (≈57s on Netlify, none on Cloudflare): an in-flight model stream is aborted and its
 *    step is redone in the next segment; in-flight tools are aborted and re-run.
 *  - approvals pause the run (`waiting_approval`) indefinitely; deciding them flips it back to `paused`.
 *  - stop: in-isolate AbortController + DB status `stopping` noticed by the heartbeat (other instances).
 *
 * History stays provider-valid: every assistant tool_call gets a tool_result (denied / stopped calls get an
 * error result), and each model step / tool batch is its own message row chained by parent_id.
 */
import { and, eq, ne, sql } from "drizzle-orm";
import type { AgentEvent, ChatRequest, PendingApprovalDTO, PermissionMode, RunStatus } from "../../../shared/src/index";
import { TERMINAL_RUN_STATUSES } from "../../../shared/src/index";
import type { Database } from "../db/client";
import { auditLogs, projects, runSteps, toolApprovals } from "../db/schema";
import { getFullModeCaps, getModelPrices, getProjectFileSync } from "../lib/settings";
import { recordLlmUsage, spendStatus } from "../usage";
import { AssistantBuilder, localizeLlmError, resolveModel, streamChat, type Fetch, type ResolvedModel, type RetryOptions } from "../llm";
import { assembleContext, type ContextHooks } from "./context";
import { buildMcpTools, mcpRisks } from "../mcp/service";
import { estimateTokens, getMemorySettings, helperModel, maybeCompact, memoryRecaller, messageTokens } from "../memory";
import { evaluate, loadGrants, loadPolicies, resolveMode, type Policy } from "./permissions";
import {
  appendStep, claimRun, getRun, heartbeat, insertMessage, lastStepSeq, runUsage, saveRun, setPartial, toMessageDTO, transition, STALE_LEASE_MS,
  type Checkpoint, type FileSyncState, type PendingTools, type RunRow,
} from "./store";
import { ToolDeferred, type FileSyncEffect, type Tool, type ToolContext, type ToolRegistry } from "./tools";
import { resolveFilePart, type FileStore } from "../storage/files";
import { RUN_NOTICE_FILE_SYNC, RUN_NOTICE_RUN_CHECK, RUN_NOTICE_RUN_SUMMARY, type Message, type Part, type RunCheckDetail } from "../../../shared/src/index";
import {
  MAX_RUN_NOTICES, conversationTodos, failureBlockError, fileGuardError, hasOpen, heldCallError, loadGuardSettings, needsPlan, planApprovedResult,
  planChangesResult, planGateError, planningSections, recordBatch, resolveRunGuards, runCheckText, runSummaryText, seenPaths, type RunCheck,
} from "./guards";
import { openTodos, readTodos, todoWrites } from "../tools/misc";
import { DEFAULT_LOCALE, AGENT_RULES_LOCALE, LocalizedError, SOURCE_LOCALE, deploymentLocale, errorText, lmsg, localizeKnown, pt, type Locale } from "../i18n";

export interface AgentEnv {
  database: Database;
  encKey: Uint8Array;
  registry: ToolRegistry;
  fetch?: Fetch;
  llmRetry?: RetryOptions;
  hooks?: ContextHooks;
  /** Heartbeat / stop-poll interval. Default 3000 ms. */
  heartbeatMs?: number;
  /** Cap on a serialized tool result fed back to the model. Default 50 000 chars. */
  maxToolResultChars?: number;
  /** Project file storage (S3); also resolves `fileId` attachment parts for the model. */
  storage?: FileStore;
  /** Cloudflare Workers AI binding (embedding via binding instead of REST). */
  ai?: import("../providers/probe").AiBinding | null;
  /** Override model resolution (tests). */
  resolveModel?: (modelRowId: string) => Promise<ResolvedModel>;
  /** Called (fire-and-forget) when a run completes normally — auto memory extraction (M10). */
  onCompleted?: (runId: string) => void;
  /** Called (fire-and-forget) when a run reaches completed / failed — the 主控臺 orchestrator advances on it. */
  onFinished?: (runId: string, status: RunStatus) => void;
}

export interface SegmentBudget {
  /** No new step starts after this many ms. */
  softMs: number;
  /** In-flight work is aborted after this many ms (undefined = never). */
  hardMs?: number;
}

export interface SegmentOptions extends SegmentBudget {
  emit?: (e: AgentEvent) => void;
  /**
   * Request arrival time (ms). The platform's wall-clock cap counts from the request, not from this function: auth,
   * migrations, skill installs and run creation all happen first, so the deadline must be measured from here.
   */
  startedAt?: number;
  /**
   * Platforms with a hard wall-clock cap (Netlify ≈60 s): when a model step is cut by the deadline, finish it in
   * background mode instead of redoing it in another capped segment, where a long answer would be cut forever.
   */
  backgroundOnDeadline?: boolean;
  /** Don't start a model step with less than this much hard budget left (default MIN_MODEL_STEP_MS). */
  minStepMs?: number;
}

/** A model step only starts when at least this much of the hard deadline is left (else pause first, fresh segment). */
export const MIN_MODEL_STEP_MS = 20_000;

/** Deadline cuts without a background fallback before the run fails instead of looping forever. */
export const MAX_DEADLINE_RETRIES = 3;

export interface SegmentOutcome {
  status: RunStatus;
  reason?: string;
}

/** Runs executing in this isolate (immediate local stop). */
const active = new Map<string, AbortController>();

export function abortLocalRun(runId: string): boolean {
  const ac = active.get(runId);
  if (!ac) return false;
  ac.abort(new Error("stopped"));
  return true;
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

function capResult(result: unknown, max: number, locale?: Locale): unknown {
  if (result === undefined) return null;
  let s: string;
  try {
    s = typeof result === "string" ? result : JSON.stringify(result);
  } catch {
    s = String(result);
  }
  if (s.length <= max) return result;
  return pt(locale, "prompt.agent.loop.contentTooLongTruncatedOriginal", { max: s.slice(0, max), p1: s.length });
}

function anySignal(signals: AbortSignal[]): AbortSignal {
  const ac = new AbortController();
  for (const s of signals) {
    if (s.aborted) {
      ac.abort(s.reason);
      break;
    }
    s.addEventListener("abort", () => ac.abort(s.reason), { once: true });
  }
  return ac.signal;
}

export async function pendingApprovals(database: Database, runId: string, registry?: ToolRegistry, locale?: Locale): Promise<PendingApprovalDTO[]> {
  const rows = await database.db.select().from(toolApprovals).where(and(eq(toolApprovals.runId, runId), eq(toolApprovals.status, "pending")));
  const mcp = rows.some((r) => r.toolName.startsWith("mcp__")) ? await mcpRisks(database).catch(() => new Map()) : new Map();
  return rows.map((r) => ({
    id: r.id,
    toolCallId: r.toolCallId,
    toolName: r.toolName,
    args: r.args,
    risk: registry?.get(r.toolName)?.risk ?? mcp.get(r.toolName) ?? "unknown",
    reason: r.kind === "question" ? pt(locale, "prompt.agent.loop.waitingForYourAnswer") : r.kind === "client" ? pt(locale, "prompt.agent.loop.waitingForTheBrowser") : r.kind === "plan" ? pt(locale, "prompt.agent.loop.waitingForPlanReview") : pt(locale, "prompt.agent.loop.needsYourApproval"),
    kind: r.kind === "question" ? ("question" as const) : r.kind === "client" ? ("client" as const) : r.kind === "plan" ? ("plan" as const) : ("approval" as const),
  }));
}

/**
 * Close a run that no segment is executing (stop while paused / waiting for approval / stale lease):
 * fill missing tool results, deny open approvals, mark stopped.
 */
export async function closeStoppedRun(database: Database, run: RunRow, emit?: (e: AgentEvent) => void): Promise<void> {
  const cp = (run.checkpoint ?? undefined) as Checkpoint | undefined;
  if (cp?.pending) await flushPendingAsStopped(database, run, cp, cp.locale ?? (await deploymentLocale(database)));
  await database.db.update(toolApprovals).set({ status: "denied", decidedAt: new Date() }).where(and(eq(toolApprovals.runId, run.id), eq(toolApprovals.status, "pending")));
  await saveRun(database, run.id, { status: "stopped", finishedAt: new Date(), checkpoint: cp ? { ...cp, finishReason: "stopped" } : null });
  await appendStep(database, run.id, "done", { status: "stopped", reason: "stopped" });
  emit?.({ type: "done", status: "stopped", reason: "stopped" });
}

async function flushPendingAsStopped(database: Database, run: RunRow, cp: Checkpoint, locale: Locale) {
  const p = cp.pending!;
  const parts = p.calls.map((c) => {
    const r = p.results[c.id] ?? { result: pt(locale, "prompt.agent.loop.theUserStoppedTheRun"), isError: true };
    return { type: "tool_result" as const, callId: c.id, name: c.name, result: r.result, ...(r.isError ? { isError: true } : {}) };
  });
  const row = await insertMessage(database, { conversationId: run.conversationId, parentId: cp.leafId, role: "tool", parts, runId: run.id });
  cp.leafId = row.id;
  cp.pending = undefined;
  return row;
}

/** At most this many tool names are kept (and named in the sync notice) per run. */
const FILE_SYNC_MAX_TOOLS = 20;

/**
 * Project file-sync guard bookkeeping for one finished tool batch. Each successful call's `Tool.fileSync` effect: a
 * project file write disarms the guard, a call that may have changed files outside the project (MCP tools not marked
 * read-only, http_request writes, client-side tools, code_run files it couldn't save) arms it. Calls in one batch run in
 * parallel, so an external change in the same batch as a project write still counts as after it. Errors never count.
 */
export function trackFileSync(state: FileSyncState | undefined, p: PendingTools, registry: ToolRegistry): FileSyncState | undefined {
  const external: string[] = [];
  let project = false;
  for (const c of p.calls) {
    const r = p.results[c.id];
    if (!r || r.isError) continue;
    const tool = registry.get(c.name);
    if (!tool) continue;
    let effect: FileSyncEffect = null;
    try {
      effect = tool.fileSync ? tool.fileSync(c.args, r.result) : tool.clientSide?.(c.args) ? "external" : null;
    } catch {
      effect = null;
    }
    if (effect === "external") external.push(c.name);
    else if (effect === "project") project = true;
  }
  if (external.length) return { ...state, external: [...new Set([...(state?.external ?? []), ...external])].slice(0, FILE_SYNC_MAX_TOOLS) };
  if (project && state?.external?.length) return { ...state, external: undefined };
  return state;
}

/** Replace `{type:"file", fileId}` parts with inline content from S3 (cached per segment). */
async function resolveFileParts(store: FileStore, msgs: Message[], cache: Map<string, Part>, locale: Locale): Promise<Message[]> {
  const out: Message[] = [];
  for (const m of msgs) {
    if (!m.parts.some((p) => p.type === "file" && p.fileId && !p.data && p.text === undefined && !p.url)) {
      out.push(m);
      continue;
    }
    const parts: Part[] = [];
    for (const p of m.parts) {
      if (p.type !== "file" || !p.fileId || p.data || p.text !== undefined || p.url) {
        parts.push(p);
        continue;
      }
      let r = cache.get(p.fileId);
      if (!r) {
        try {
          r = await resolveFilePart(store, p, locale);
        } catch (e) {
          r = { type: "text", text: pt(locale, "prompt.agent.loop.attachmentFailedToRead", { name: p.name, error: errMsg(e) }) };
        }
        cache.set(p.fileId, r);
      }
      parts.push(r);
    }
    out.push({ ...m, parts });
  }
  return out;
}

export async function runSegment(env: AgentEnv, runId: string, opts: SegmentOptions): Promise<SegmentOutcome> {
  const { database: db, registry } = env;
  const emit = (e: AgentEvent) => {
    try {
      opts.emit?.(e);
    } catch {
      /* client gone: keep working, everything is persisted */
    }
  };
  const t0 = opts.startedAt ?? Date.now();
  const elapsed = () => Date.now() - t0;

  const run = await claimRun(db, runId);
  if (!run) {
    const cur = await getRun(db, runId);
    const locale = (cur?.checkpoint as Checkpoint | null | undefined)?.locale ?? (await deploymentLocale(db));
    if (!cur) {
      emit({ type: "error", error: { message: pt(locale, "prompt.agent.loop.runNotFound"), code: "not_found" } });
      return { status: "failed", reason: "not_found" };
    }
    emit({ type: "run", runId, conversationId: cur.conversationId, userMessageId: cur.userMessageId, status: cur.status as RunStatus });
    if (cur.status === "stopping" && Date.now() - cur.updatedAt.getTime() > STALE_LEASE_MS) {
      await closeStoppedRun(db, cur, emit);
      return { status: "stopped" };
    }
    if (cur.status === "waiting_approval") {
      emit({ type: "approval-required", approvals: await pendingApprovals(db, runId, registry, locale) });
      emit({ type: "done", status: "waiting_approval" });
      return { status: "waiting_approval" };
    }
    if (TERMINAL_RUN_STATUSES.includes(cur.status as RunStatus)) {
      const ccp = cur.checkpoint as Checkpoint | null;
      emit({ type: "done", status: cur.status as RunStatus, reason: ccp?.finishReason, ...(ccp?.capLimit !== undefined ? { limit: ccp.capLimit } : {}) });
      return { status: cur.status as RunStatus };
    }
    emit({ type: "error", error: { message: pt(locale, "prompt.agent.loop.thisRunIsInProgress"), code: "busy", retryable: true } });
    return { status: cur.status as RunStatus, reason: "busy" };
  }

  const stopAc = new AbortController();
  active.set(runId, stopAc);
  const deadlineAc = new AbortController();
  // The cap counts from the request (startedAt), so subtract the time already spent before this segment began.
  const hardLeft = opts.hardMs === undefined
    ? undefined
    : Math.max(1, (opts.startedAt ?? Date.now()) + opts.hardMs - Date.now());
  const deadlineTimer = hardLeft !== undefined ? setTimeout(() => deadlineAc.abort(new Error("deadline")), hardLeft) : undefined;
  const hb = setInterval(() => {
    heartbeat(db, runId)
      .then((s) => {
        if (s === "stopping") stopAc.abort(new Error("stopped"));
      })
      .catch(() => {});
  }, env.heartbeatMs ?? 3000);
  const workSignal = anySignal([stopAc.signal, deadlineAc.signal]);

  try {
    return await segmentBody(env, run, opts, emit, elapsed, stopAc.signal, deadlineAc.signal, workSignal);
  } catch (e) {
    // Unexpected failure: record it; the lease goes stale so the run could be retried by "continue".
    // (Text in the run's language: zh-TW runs record exactly `e.message`, as before.)
    const loc = (run.checkpoint as Checkpoint | null)?.locale ?? (await deploymentLocale(db).catch(() => DEFAULT_LOCALE));
    const text = loc === SOURCE_LOCALE ? errMsg(e) : localizeLlmError(loc, errorText(loc, e));
    await saveRun(db, runId, { status: "failed", error: text, finishedAt: new Date() }).catch(() => {});
    await appendStep(db, runId, "error", { message: text }).catch(() => {});
    emit({ type: "error", error: { message: text, code: "internal" } });
    emit({ type: "done", status: "failed", reason: "internal" });
    return { status: "failed", reason: text };
  } finally {
    clearInterval(hb);
    if (deadlineTimer) clearTimeout(deadlineTimer);
    active.delete(runId);
  }
}

async function segmentBody(
  env: AgentEnv,
  run: RunRow,
  opts: SegmentOptions,
  emit: (e: AgentEvent) => void,
  elapsed: () => number,
  stopSignal: AbortSignal,
  deadlineSignal: AbortSignal,
  workSignal: AbortSignal,
): Promise<SegmentOutcome> {
  const { database: db } = env;
  const runId = run.id;
  const conversationId = run.conversationId;
  const cp = { ...(run.checkpoint as Checkpoint) };
  /**
   * Language of everything this run tells the model (system prompt sections, tool descriptions, tool results) and of
   * the notices it records: chosen when the run was created (`cp.locale`, interactive turns) or the deployment setting
   * (scheduled / console / A2A / Agent API runs). Unset everywhere ⇒ zh-TW, byte-identical to earlier versions.
   */
  const locale: Locale = cp.locale ?? (await deploymentLocale(db));
  let stepCount = run.stepCount;
  emit({ type: "run", runId, conversationId, userMessageId: run.userMessageId, status: "running" });

  const { mode: resolvedMode, projectId } = await resolveMode(db, conversationId);
  // MCP tools of the enabled servers (project allow-list applied) join the registry for this segment.
  const registry = env.registry.withTools(await buildMcpTools(db, projectId, locale).catch(() => []));
  const mode = (run.permissionMode as PermissionMode | null) ?? resolvedMode;
  const policies: Policy[] = await loadPolicies(db, conversationId, projectId);
  const grants = await loadGrants(db, conversationId);
  if (!run.modelId) throw new LocalizedError(lmsg("prompt.agent.loop.thisRunHasNoModel"));
  const model = await (env.resolveModel ? env.resolveModel(run.modelId) : resolveModel(db, env.encKey, run.modelId, env.fetch));
  if (env.llmRetry) model.cfg.retry = env.llmRetry;
  const maxChars = env.maxToolResultChars ?? 50_000;
  let enabledTools: string[] | null = null;
  if (projectId) {
    const [p] = await db.db.select({ t: projects.enabledTools }).from(projects).where(eq(projects.id, projectId)).limit(1);
    enabledTools = Array.isArray(p?.t) ? p.t : null;
  }
  const hasAgents = registry.list().some((t) => t.needsAgents)
    ? !!(await db.query<{ ok: boolean }>(`SELECT EXISTS (SELECT 1 FROM agents WHERE enabled) AS ok`).catch(() => [{ ok: false }]))[0]?.ok
    : false;
  /** Project tool filter (`enabledTools`, null = all) + project-only tools + 主控臺 tools only when agents exist. */
  const toolAvailable = (t: Tool) => (!t.projectOnly || !!projectId) && (!t.needsAgents || hasAgents) && (enabledTools === null || enabledTools.includes(t.name));
  /** Why http_request (the only way to use vault secrets) is not usable in this run — stated in the # 密鑰 section. */
  const httpUnavailable = ((): string | null => {
    const t = registry.get("http_request");
    if (!t) return null;
    if (!toolAvailable(t)) {
      return pt(locale, "prompt.agent.loop.thisProjectSEnabledTools");
    }
    if (mode === "plan") {
      return pt(locale, "prompt.agent.loop.theCurrentPermissionModeIs");
    }
    const d = evaluate({ mode, toolName: t.name, risk: t.risk, targets: {}, policies, grants, locale });
    if (d.decision === "deny") return pt(locale, "prompt.agent.loop.permissionRulesForbidHttpRequest", { reason: d.reason });
    return null;
  })();
  const fullCaps = mode === "full" ? await getFullModeCaps(db) : null;
  const stepLimit = fullCaps?.maxSteps ?? run.maxSteps;
  const stepReason = fullCaps?.maxSteps ? "full_mode_step_cap" : "max_steps";
  const capBase = cp.capBase ?? { steps: 0, tokens: 0, costUsd: 0 };
  const prices = await getModelPrices(db);
  /** Project file-sync guard (setting `project_file_sync`, default on): system-prompt rule + one sync notice per run. */
  const fileSyncSetting = projectId ? await getProjectFileSync(db) : false;
  const fileSyncGuard = fileSyncSetting && mode !== "plan";
  /** A tool the model can call in this run (offered, enabled, not denied by the permission mode or a rule). */
  const usable = (name: string): boolean => {
    const t = registry.get(name);
    if (!t || !toolAvailable(t)) return false;
    if (mode === "plan" && t.risk !== "read") return false;
    return evaluate({ mode, toolName: t.name, risk: t.risk, targets: {}, policies, grants, locale }).decision !== "deny";
  };
  /** Task planning + guards for this run, after switching off what this run can't satisfy (agent/guards.ts). */
  const guardCfg = resolveRunGuards(await loadGuardSettings(db, projectId), { mode, projectId, interactive: !!cp.interactive, usable });
  const todoUsable = usable("todo");

  const audit = (toolName: string, decision: string, detail: Record<string, unknown>) =>
    db.db.insert(auditLogs).values({ action: "tool_call", runId, conversationId, toolName, decision, detail });

  const finalize = async (status: RunStatus, reason?: string, error?: string, limit?: number): Promise<SegmentOutcome> => {
    cp.finishReason = reason;
    cp.capLimit = limit;
    await setPartial(db, runId, null).catch(() => {}); // no run is generating any more: stale live text must not linger
    await saveRun(db, runId, { status, finishedAt: new Date(), checkpoint: cp, error: error ?? null, stepCount });
    await appendStep(db, runId, "done", { status, reason, error, ...(limit !== undefined ? { limit } : {}) });
    emit({ type: "done", status, reason, ...(limit !== undefined ? { limit } : {}) });
    if (status === "completed") {
      try {
        env.onCompleted?.(runId);
      } catch {
        /* never affects the run */
      }
    }
    try {
      env.onFinished?.(runId, status);
    } catch {
      /* never affects the run */
    }
    return { status, reason };
  };

  const finalizeStopped = async (): Promise<SegmentOutcome> => {
    if (cp.pending) {
      const row = await flushPendingAsStopped(db, run, cp, locale);
      emit({ type: "message", message: toMessageDTO(row) });
    }
    await db.db.update(toolApprovals).set({ status: "denied", decidedAt: new Date() }).where(and(eq(toolApprovals.runId, runId), eq(toolApprovals.status, "pending")));
    return finalize("stopped", "stopped");
  };

  const pause = async (
    reason: "budget" | "deadline",
    extra: { mode?: "stream" | "background"; attempt?: number } = {},
  ): Promise<SegmentOutcome> => {
    const ok = await transition(db, runId, ["running"], { status: "paused", checkpoint: cp, stepCount });
    if (!ok) return finalizeStopped(); // a stop request arrived meanwhile
    await appendStep(db, runId, "continue", { reason, ...extra });
    emit({ type: "continue", runId, reason, ...extra });
    return { status: "paused", reason };
  };

  const saveCp = () => saveRun(db, runId, { checkpoint: cp, stepCount });
  const segmentStart = Date.now() - elapsed();
  const deadline = opts.hardMs !== undefined ? segmentStart + opts.hardMs : undefined;
  const toolCtx = (callId: string): ToolContext => ({
    runId, conversationId, projectId, signal: workSignal, database: db, encKey: env.encKey,
    fetch: env.fetch ?? ((...a) => fetch(...a)), storage: env.storage, ai: env.ai, callId, deadline, model, registry,
    locale,
  });
  /** A result already recorded in run_steps for this call (crash between recording and checkpointing). */
  const recordedResult = async (callId: string): Promise<{ result: unknown; isError?: boolean } | undefined> => {
    const [row] = await db.db.select({ payload: runSteps.payload }).from(runSteps)
      .where(and(eq(runSteps.runId, runId), eq(runSteps.kind, "tool_result"), sql`${runSteps.payload}->>'callId' = ${callId}`)).limit(1);
    if (!row) return undefined;
    const pl = row.payload as { result: unknown; isError?: boolean };
    return { result: pl.result, ...(pl.isError ? { isError: true } : {}) };
  };

  let modelStepsThisSegment = 0;
  /** Something was persisted in this segment (a model step or a batch of tool results): pausing now still advances. */
  let progressed = false;
  const fileCache = new Map<string, Part>();
  let lastInputTokens = 0;
  const memSettings = await getMemorySettings(db);
  const hooks: ContextHooks = {
    ...env.hooks,
    memoriesSection: env.hooks?.memoriesSection ?? memoryRecaller({ database: db, encKey: env.encKey, fetch: env.fetch ?? ((...a) => fetch(...a)), runId }),
  };

  for (;;) {
    if (stopSignal.aborted) return finalizeStopped();

    // ---------- 1. pending tool calls ----------
    if (cp.pending) {
      const p: PendingTools = cp.pending;
      const waiting: PendingApprovalDTO[] = [];
      const toRun: { call: PendingTools["calls"][number]; tool: Tool; decision: string }[] = [];
      const setResult = (id: string, result: unknown, isError?: boolean) => {
        p.results[id] = { result, ...(isError ? { isError: true } : {}) };
      };
      /** Permission granted: run server-side, or hand a client-side call (code_run python) to the browser. */
      const allowRun = async (call: PendingTools["calls"][number], tool: Tool, decision: string) => {
        if (!tool.clientSide?.(call.args)) {
          toRun.push({ call, tool, decision });
          return;
        }
        const finish = async (result: unknown, isError: boolean, auditDecision: string) => {
          setResult(call.id, result, isError);
          await audit(call.name, auditDecision, { callId: call.id, args: call.args, isError, mode, clientSide: true });
          await appendStep(db, runId, "tool_result", { callId: call.id, name: call.name, isError, result });
          emit({ type: "tool-result", callId: call.id, name: call.name, result, isError });
        };
        const prior = await recordedResult(call.id);
        if (prior) return finish(prior.result, !!prior.isError, "reused");
        const [cl] = await db.db.select().from(toolApprovals).where(and(eq(toolApprovals.runId, runId), eq(toolApprovals.toolCallId, call.id), eq(toolApprovals.kind, "client"))).limit(1);
        if (!cl) {
          let clientArgs: unknown;
          try {
            clientArgs = tool.prepareClient ? await tool.prepareClient(call.args, toolCtx(call.id)) : call.args;
          } catch (e) {
            return finish(pt(locale, "prompt.common.toolFailed", { error: errorText(locale, e) }), true, decision);
          }
          const [row] = await db.db.insert(toolApprovals).values({ runId, conversationId, toolCallId: call.id, toolName: call.name, args: clientArgs as object, kind: "client" }).returning();
          await audit(call.name, decision, { callId: call.id, args: call.args, mode, clientSide: true });
          await appendStep(db, runId, "approval", { approvalId: row.id, toolCallId: call.id, toolName: call.name, args: clientArgs, status: "pending", kind: "client" });
          waiting.push({ id: row.id, toolCallId: call.id, toolName: call.name, args: clientArgs, risk: tool.risk, reason: pt(locale, "prompt.agent.loop.waitingForTheBrowser"), kind: "client" });
        } else if (cl.status === "pending") {
          waiting.push({ id: cl.id, toolCallId: call.id, toolName: call.name, args: cl.args, risk: tool.risk, reason: pt(locale, "prompt.agent.loop.waitingForTheBrowser"), kind: "client" });
        } else if (cl.status === "approved") {
          const ans = cl.answer as { ok?: boolean } | null;
          await finish(ans ?? { ok: false, error: pt(locale, "prompt.agent.loop.theBrowserReturnedNoResult") }, !ans || ans.ok === false, "client_result");
        } else {
          await finish(pt(locale, "prompt.agent.loop.theUserCancelledTheBrowser"), true, "client_cancelled");
        }
      };
      const refused = new Set(p.refused ?? []);
      const refuse = async (call: PendingTools["calls"][number], msg: string, reason: string) => {
        setResult(call.id, msg, true);
        refused.add(call.id);
        await audit(call.name, "deny", { callId: call.id, args: call.args, reason, mode });
        await appendStep(db, runId, "tool_result", { callId: call.id, name: call.name, isError: true, result: msg });
        emit({ type: "tool-result", callId: call.id, name: call.name, result: msg, isError: true });
      };
      let seenCache: Promise<Set<string>> | null = null;
      const seen = () => (seenCache ??= seenPaths(db, conversationId, cp.leafId));
      /** An earlier run's plan with open items that this run hasn't confirmed (the plan gate asks to resend it). */
      const earlierPlanOpen = !cp.guards?.planned && openTodos(await conversationTodos(db, conversationId)).length > 0;
      /** The plan review was just answered with "describe changes": calls held for it are refused, not run. */
      let reviewDenied = false;
      const reviewInBatch = () => !!cp.guards?.reviewCallId && p.calls.some((c) => c.id === cp.guards?.reviewCallId);
      const planDto = (row: typeof toolApprovals.$inferSelect): PendingApprovalDTO => ({
        id: row.id, toolCallId: row.toolCallId, toolName: row.toolName, args: row.args, risk: "read", reason: pt(locale, "prompt.agent.loop.waitingForPlanReview"), kind: "plan",
      });
      // todo calls first: a plan written in this batch counts for the batch's other calls (and the review holds them)
      const ordered = [...p.calls.filter((c) => c.name === "todo"), ...p.calls.filter((c) => c.name !== "todo")];
      for (const call of ordered) {
        if (p.results[call.id]) continue;
        const found = registry.get(call.name);
        if (found && !toolAvailable(found)) {
          const msg = found.projectOnly && !projectId ? pt(locale, "prompt.agent.loop.canOnlyBeUsedIn", { name: call.name }) : pt(locale, "prompt.agent.loop.isNotEnabledInThis", { name: call.name });
          setResult(call.id, msg, true);
          await audit(call.name, "deny", { callId: call.id, reason: "tool_disabled" });
          emit({ type: "tool-result", callId: call.id, name: call.name, result: msg, isError: true });
          continue;
        }
        const tool = found;
        if (!tool) {
          setResult(call.id, pt(locale, "prompt.agent.loop.unknownTool", { name: call.name }), true);
          await audit(call.name, "deny", { callId: call.id, reason: "unknown_tool" });
          emit({ type: "tool-result", callId: call.id, name: call.name, result: p.results[call.id].result, isError: true });
          continue;
        }
        const argErr = p.argErrors?.[call.id];
        if (argErr) {
          setResult(call.id, localizeKnown(locale, argErr, ["prompt.llm.types.toolArgumentsArenTValid"]), true);
          await audit(call.name, "deny", { callId: call.id, reason: "bad_arguments" });
          emit({ type: "tool-result", callId: call.id, name: call.name, result: p.results[call.id].result, isError: true });
          continue;
        }
        // ---- plan review (setting planApproval): the todo call whose result waits for the user's decision ----
        if (tool.name === "todo" && cp.guards?.reviewCallId === call.id) {
          const [rv] = await db.db.select().from(toolApprovals).where(and(eq(toolApprovals.runId, runId), eq(toolApprovals.toolCallId, call.id), eq(toolApprovals.kind, "plan"))).limit(1);
          if (rv?.status === "pending") {
            waiting.push(planDto(rv));
            continue;
          }
          const g0 = cp.guards;
          let result: unknown;
          if (rv?.status === "approved") {
            result = planApprovedResult(g0.reviewResult);
            cp.guards = { ...g0, review: "approved", reviewCallId: undefined, reviewResult: undefined };
          } else {
            result = planChangesResult(g0.reviewResult, typeof rv?.answer === "string" ? rv.answer : "");
            cp.guards = { ...g0, review: undefined, planned: false, reviewCallId: undefined, reviewResult: undefined };
            reviewDenied = true;
          }
          setResult(call.id, result);
          await audit(call.name, rv?.status === "approved" ? "plan_approved" : "plan_changes", { callId: call.id });
          await appendStep(db, runId, "tool_result", { callId: call.id, name: call.name, isError: false, result });
          emit({ type: "tool-result", callId: call.id, name: call.name, result });
          continue;
        }
        // ---- todo runs inline (before the batch's other calls): it is never blocked, and a plan written here counts ----
        if (tool.name === "todo") {
          const g0 = evaluate({ mode, toolName: tool.name, risk: tool.risk, targets: registry.targetsOf(tool, call.args), policies, grants, locale });
          if (g0.decision === "allow") {
            let result: unknown;
            let isError = false;
            try {
              result = await tool.execute(call.args, toolCtx(call.id));
            } catch (e) {
              result = pt(locale, "prompt.common.toolFailed", { error: errorText(locale, e) });
              isError = true;
            }
            result = capResult(result, maxChars, locale);
            if (!isError && todoWrites(call.args)) {
              cp.guards = { ...cp.guards, planned: true };
              if (guardCfg.approval && cp.guards.review !== "approved") {
                const items = readTodos((result as { items?: unknown })?.items);
                const [row] = await db.db.insert(toolApprovals).values({ runId, conversationId, toolCallId: call.id, toolName: call.name, args: { items }, kind: "plan" }).returning();
                cp.guards = { ...cp.guards, review: "pending", reviewCallId: call.id, reviewResult: result };
                await audit(call.name, "plan_review", { callId: call.id, args: call.args, mode });
                await appendStep(db, runId, "approval", { approvalId: row.id, toolCallId: call.id, toolName: call.name, args: { items }, status: "pending", kind: "plan" });
                waiting.push(planDto(row));
                continue;
              }
            }
            setResult(call.id, result, isError);
            await audit(call.name, g0.source === "grant" ? "allow_grant" : "allow", { callId: call.id, args: call.args, isError, mode });
            await appendStep(db, runId, "tool_result", { callId: call.id, name: call.name, isError, result });
            emit({ type: "tool-result", callId: call.id, name: call.name, result, isError });
            continue;
          }
          // ask / deny: the permission gate below handles it like any other call
        }
        if (tool.interactive) {
          const [appr] = await db.db.select().from(toolApprovals).where(and(eq(toolApprovals.runId, runId), eq(toolApprovals.toolCallId, call.id))).limit(1);
          if (!appr) {
            const [row] = await db.db.insert(toolApprovals).values({ runId, conversationId, toolCallId: call.id, toolName: call.name, args: call.args as object, kind: "question" }).returning();
            await appendStep(db, runId, "approval", { approvalId: row.id, toolCallId: call.id, toolName: call.name, args: call.args, status: "pending", kind: "question" });
            waiting.push({ id: row.id, toolCallId: call.id, toolName: call.name, args: call.args, risk: tool.risk, reason: pt(locale, "prompt.agent.loop.waitingForYourAnswer"), kind: "question" });
          } else if (appr.status === "pending") {
            waiting.push({ id: appr.id, toolCallId: call.id, toolName: call.name, args: call.args, risk: tool.risk, reason: pt(locale, "prompt.agent.loop.waitingForYourAnswer"), kind: "question" });
          } else {
            const result = appr.status === "approved" ? { answer: appr.answer } : { skipped: true, note: pt(locale, "prompt.agent.loop.theUserSkippedThisQuestion") };
            setResult(call.id, result);
            await audit(call.name, appr.status === "approved" ? "answered" : "skipped", { callId: call.id });
            await appendStep(db, runId, "tool_result", { callId: call.id, name: call.name, isError: false, result });
            emit({ type: "tool-result", callId: call.id, name: call.name, result });
          }
          continue;
        }
        // ---- guards, in their fixed precedence order, all before the permission gate (agent/guards.ts) ----
        if (needsPlan(guardCfg, tool, call.args)) {
          if (reviewDenied) {
            await refuse(call, heldCallError(), "plan_review_changes");
            continue;
          }
          if (!cp.guards?.planned) {
            await refuse(call, planGateError(call.name, earlierPlanOpen), "plan_gate");
            continue;
          }
          if (cp.guards.review === "pending" && reviewInBatch()) continue; // held until the plan review is decided
        }
        {
          const fe = await fileGuardError({ g: guardCfg, call, projectId, storage: env.storage, seen });
          if (fe) {
            await refuse(call, fe, "file_guard");
            continue;
          }
          const fb = failureBlockError(guardCfg, cp.guards ?? {}, call);
          if (fb) {
            await refuse(call, fb, "repeated_failures");
            continue;
          }
        }
        const g = evaluate({ mode, toolName: tool.name, risk: tool.risk, targets: registry.targetsOf(tool, call.args), policies, grants, locale });
        if (g.decision === "allow") {
          await allowRun(call, tool, g.source === "grant" ? "allow_grant" : "allow");
        } else if (g.decision === "deny") {
          const msg = pt(locale, "prompt.agent.loop.permissionDeniedFor", { name: call.name, reason: g.reason });
          setResult(call.id, msg, true);
          refused.add(call.id);
          await audit(call.name, "deny", { callId: call.id, args: call.args, reason: g.reason, mode });
          await appendStep(db, runId, "tool_result", { callId: call.id, name: call.name, isError: true, result: msg });
          emit({ type: "tool-result", callId: call.id, name: call.name, result: msg, isError: true });
        } else {
          const [appr] = await db.db.select().from(toolApprovals).where(and(eq(toolApprovals.runId, runId), eq(toolApprovals.toolCallId, call.id), ne(toolApprovals.kind, "client"))).limit(1);
          if (!appr) {
            const [row] = await db.db.insert(toolApprovals).values({ runId, conversationId, toolCallId: call.id, toolName: call.name, args: call.args as object }).returning();
            await audit(call.name, "ask", { callId: call.id, args: call.args, reason: g.reason, mode });
            await appendStep(db, runId, "approval", { approvalId: row.id, toolCallId: call.id, toolName: call.name, args: call.args, status: "pending" });
            waiting.push({ id: row.id, toolCallId: call.id, toolName: call.name, args: call.args, risk: tool.risk, reason: g.reason });
          } else if (appr.status === "approved") {
            if (appr.scope === "conversation") grants.add(call.name);
            await allowRun(call, tool, "approved");
          } else if (appr.status === "denied") {
            const msg = pt(locale, "prompt.agent.loop.theUserDeclinedToRun");
            setResult(call.id, msg, true);
            refused.add(call.id);
            await audit(call.name, "denied", { callId: call.id, args: call.args });
            await appendStep(db, runId, "tool_result", { callId: call.id, name: call.name, isError: true, result: msg });
            emit({ type: "tool-result", callId: call.id, name: call.name, result: msg, isError: true });
          } else {
            waiting.push({ id: appr.id, toolCallId: call.id, toolName: call.name, args: call.args, risk: tool.risk, reason: g.reason });
          }
        }
      }

      p.refused = refused.size ? [...refused] : undefined;

      // Parallel execution of everything allowed.
      let deferred = false;
      await Promise.all(
        toRun.map(async ({ call, tool, decision }) => {
          const started = Date.now();
          let result: unknown;
          let isError = false;
          if (tool.nonIdempotent) {
            const prior = await recordedResult(call.id);
            if (prior) {
              // Already executed in an earlier (interrupted) segment: never repeat its side effects.
              setResult(call.id, prior.result, prior.isError);
              emit({ type: "tool-result", callId: call.id, name: call.name, result: prior.result, isError: prior.isError });
              return;
            }
          }
          try {
            result = await tool.execute(call.args, toolCtx(call.id));
          } catch (e) {
            if (e instanceof ToolDeferred) {
              deferred = true; // not enough time left in this segment: run it in the next one
              return;
            }
            if (workSignal.aborted) return; // re-run next segment (deadline) or flushed as stopped
            result = pt(locale, "prompt.common.toolFailed", { error: errorText(locale, e) });
            isError = true;
          }
          result = capResult(result, maxChars, locale);
          setResult(call.id, result, isError);
          await audit(call.name, decision, { callId: call.id, args: call.args, isError, durationMs: Date.now() - started, mode });
          await appendStep(db, runId, "tool_result", { callId: call.id, name: call.name, isError, result });
          emit({ type: "tool-result", callId: call.id, name: call.name, result, isError });
        }),
      );
      await saveCp();

      if (stopSignal.aborted) return finalizeStopped();
      if (deadlineSignal.aborted || deferred) return pause("deadline");
      if (waiting.length) {
        const ok = await transition(db, runId, ["running"], { status: "waiting_approval", checkpoint: cp, stepCount });
        if (!ok) return finalizeStopped();
        // Everything may have been answered while this batch was being prepared (e.g. a fast browser-side result): the
        // decision then saw the run still `running` and couldn't resume it. Take the run back and go on instead of waiting.
        const [open] = await db.db.select({ id: toolApprovals.id }).from(toolApprovals).where(and(eq(toolApprovals.runId, runId), eq(toolApprovals.status, "pending"))).limit(1);
        if (!open && (await transition(db, runId, ["waiting_approval"], { status: "running" }))) continue;
        emit({ type: "approval-required", approvals: waiting });
        emit({ type: "done", status: "waiting_approval" });
        return { status: "waiting_approval" };
      }

      const parts = p.calls.map((c) => {
        const r = p.results[c.id];
        return { type: "tool_result" as const, callId: c.id, name: c.name, result: r.result, ...(r.isError ? { isError: true } : {}) };
      });
      const row = await insertMessage(db, { conversationId, parentId: cp.leafId, role: "tool", parts, runId });
      const dto = toMessageDTO(row);
      await appendStep(db, runId, "message", { message: dto });
      emit({ type: "message", message: dto });
      cp.leafId = row.id;
      if (fileSyncGuard) cp.fileSync = trackFileSync(cp.fileSync, p, registry);
      cp.guards = recordBatch(cp.guards ?? {}, p, registry, new Set(p.refused ?? []));
      cp.pending = undefined;
      await saveCp();
      progressed = true;
    }

    // ---------- 2. limits ----------
    // Step limit: in 全部權限 mode the full-mode cap replaces the per-run `max_steps` setting when it is set (it used to
    // be applied on top, so a full-mode run stopped at 25 steps long before its 50-step cap). Every cap counts from the
    // baseline recorded by the last 繼續執行 after a cap stop, so continuing grants a fresh allowance.
    if (stepCount - capBase.steps >= stepLimit) return finalize("completed", stepReason, undefined, stepLimit);
    if (modelStepsThisSegment > 0 && elapsed() >= opts.softMs) return pause("budget");
    if (deadlineSignal.aborted) return pause("deadline");
    // Never start a model step the hard deadline would cut mid-stream: its output would be thrown away and
    // regenerated (and a step longer than one segment would loop forever). Hand it a fresh segment instead.
    // Only after progress: a segment must always move the run forward, otherwise a request whose pre-work ate the
    // budget would pause immediately and the client would re-POST the same doomed segment forever.
    if (progressed && deadline !== undefined && deadline - Date.now() < Math.min(opts.minStepMs ?? MIN_MODEL_STEP_MS, (opts.hardMs ?? 0) * 0.6)) {
      return pause("budget");
    }
    if (fullCaps && (fullCaps.maxTokens || fullCaps.maxCostUsd)) {
      const u = await runUsage(db, runId);
      if (fullCaps.maxTokens && u.tokens - capBase.tokens >= fullCaps.maxTokens) return finalize("completed", "full_mode_token_cap", undefined, fullCaps.maxTokens);
      if (fullCaps.maxCostUsd && u.costUsd - capBase.costUsd >= fullCaps.maxCostUsd) return finalize("completed", "full_mode_cost_cap", undefined, fullCaps.maxCostUsd);
    }

    // ---------- spend caps (用量): checked before every model call ----------
    {
      const spend = await spendStatus(db, undefined, locale);
      if (spend.daily === "blocked" || spend.monthly === "blocked") {
        await appendStep(db, runId, "error", { message: spend.message, code: "spend_cap" });
        emit({ type: "error", error: { message: spend.message!, code: "spend_cap" } });
        return finalize("failed", "spend_cap", spend.message!);
      }
      if (spend.message && !cp.spendWarned) {
        cp.spendWarned = true;
        await appendStep(db, runId, "spend_warning", { message: spend.message });
        await saveCp();
      }
    }

    // ---------- 3. model step ----------
    const planning = planningSections(guardCfg, todoUsable ? await conversationTodos(db, conversationId) : [], cp.guards ?? {}, todoUsable);
    let ctx = await assembleContext(db, conversationId, cp.leafId, hooks, { httpUnavailable, locale, storage: env.storage, projectFileSync: fileSyncSetting, planning });
    const tools = registry.defs((t) => toolAvailable(t) && (mode === "plan" ? t.risk === "read" : true), locale);
    // Compaction (M10): summarize older turns when the prompt nears the model's context window.
    {
      const fixed = estimateTokens(ctx.system) + estimateTokens(JSON.stringify(tools));
      const est = fixed + ctx.messages.reduce((n, m) => n + messageTokens(m), 0);
      const slack = Math.max(0, lastInputTokens - est); // provider-reported size beats the estimate
      const window = model.contextLength ?? memSettings.compaction.defaultContextTokens;
      if (memSettings.compaction.enabled && est + slack > window * memSettings.compaction.threshold) {
        try {
          const helper = memSettings.helperModelId ? await helperModel(db, env.encKey, env.fetch, null) : null;
          const r = await maybeCompact(db, conversationId, cp.leafId, model, { systemTokens: fixed + slack, signal: workSignal, helper, locale });
          if (r.compacted) {
            await appendStep(db, runId, "compacted", { summarizedMessages: r.summarizedMessages });
            ctx = await assembleContext(db, conversationId, cp.leafId, hooks, { httpUnavailable, locale, storage: env.storage, projectFileSync: fileSyncSetting, planning });
          }
        } catch (e) {
          if (workSignal.aborted) return stopSignal.aborted ? finalizeStopped() : pause("deadline");
          await appendStep(db, runId, "compaction_failed", { error: (e as Error).message });
        }
      }
    }
    if (env.storage) ctx.messages = await resolveFileParts(env.storage, ctx.messages, fileCache, locale);
    const req: ChatRequest = {
      model: model.model,
      system: ctx.system,
      messages: ctx.messages,
      tools,
      ...(cp.options?.maxTokens ? { maxTokens: cp.options.maxTokens } : {}),
      ...(cp.options?.temperature !== undefined ? { temperature: cp.options.temperature } : {}),
      ...(cp.options?.reasoning ? { reasoning: cp.options.reasoning } : {}),
    };
    const b = new AssistantBuilder();
    // Background mode has no SSE consumer: publish the step's text as it is generated so polling pages show it live.
    const live = run.mode === "background" ? partialWriter(db, runId, await lastStepSeq(db, runId).catch(() => 0)) : null;
    try {
      for await (const ev of streamChat(model.cfg, req, { signal: workSignal, locale })) {
        b.push(ev);
        live?.push(ev);
        if (ev.type !== "finish" && ev.type !== "error") emit(ev);
      }
    } finally {
      await live?.stop();
    }
    modelStepsThisSegment++;

    if (b.error?.code === "aborted") {
      if (stopSignal.aborted) {
        const partial = b.message().parts.filter((x) => x.type === "text" || x.type === "reasoning");
        if (partial.some((x) => x.type === "text" && x.text)) {
          const row = await insertMessage(db, { conversationId, parentId: cp.leafId, role: "assistant", parts: partial, runId, modelId: model.modelRowId });
          cp.leafId = row.id;
          emit({ type: "message", message: toMessageDTO(row) });
        }
        return finalizeStopped();
      }
      // The provider billed this attempt even though it was cut: record what it reported.
      if (b.usage) {
        lastInputTokens = b.usage.inputTokens ?? 0;
        await recordLlmUsage(db, { providerId: model.providerId, model: model.model, modelRowId: model.modelRowId, runId, conversationId, usage: b.usage }, prices).catch(() => {});
      }
      if (opts.backgroundOnDeadline && run.mode === "stream") {
        // The step alone outlasts a capped segment: finish it in background mode (long budget) instead of redoing the
        // same step in another capped segment, where a long answer would be cut forever.
        cp.deadlineRetries = 0;
        const ok = await transition(db, runId, ["running"], { status: "paused", mode: "background", checkpoint: cp, stepCount });
        if (!ok) return finalizeStopped();
        await appendStep(db, runId, "continue", { reason: "deadline", mode: "background" });
        // Publish what was already streamed so the page keeps it while the background step catches up.
        await setPartial(db, runId, { base: await lastStepSeq(db, runId).catch(() => 0), text: b.text, reasoning: reasoningOf(b.message().parts) }).catch(() => {});
        emit({ type: "continue", runId, reason: "deadline", mode: "background" });
        return { status: "paused", reason: "deadline_background" };
      }
      // No background fallback: bound the retries. A step that never fits a segment must fail loudly, not loop.
      cp.deadlineRetries = (cp.deadlineRetries ?? 0) + 1;
      await saveCp();
      if (cp.deadlineRetries >= MAX_DEADLINE_RETRIES) {
        const message = pt(locale, "prompt.agent.loop.thisReplyExceededThePlatform", { MAX_DEADLINE_RETRIES });
        // Recorded in the step log too: pages watching a background run (step-log tap / polling) only see what is logged.
        await appendStep(db, runId, "error", { message, code: "deadline_limit" });
        emit({ type: "error", error: { message, code: "deadline_limit", retryable: false } });
        return finalize("failed", "deadline_limit", message);
      }
      return pause("deadline", { attempt: cp.deadlineRetries }); // step is redone next segment
    }

    if (b.usage) {
      lastInputTokens = b.usage.inputTokens ?? 0;
      await recordLlmUsage(db, { providerId: model.providerId, model: model.model, modelRowId: model.modelRowId, runId, conversationId, usage: b.usage }, prices);
    }

    if (b.error) {
      const partial = b.message().parts.filter((x) => x.type === "text");
      if (partial.length) {
        const row = await insertMessage(db, { conversationId, parentId: cp.leafId, role: "assistant", parts: partial, runId, modelId: model.modelRowId });
        cp.leafId = row.id;
        emit({ type: "message", message: toMessageDTO(row) });
      }
      await appendStep(db, runId, "error", { error: b.error });
      emit({ type: "error", error: b.error });
      return finalize("failed", "model_error", b.error.message);
    }

    const msg = b.message();
    stepCount++;
    cp.deadlineRetries = 0;
    if (!msg.parts.length) return finalize("completed", b.finish ?? "empty");
    const row = await insertMessage(db, { conversationId, parentId: cp.leafId, role: "assistant", parts: msg.parts, runId, modelId: model.modelRowId });
    const dto = toMessageDTO(row);
    await appendStep(db, runId, "message", { message: dto, finish: b.finish, usage: b.usage });
    if (live) await setPartial(db, runId, null).catch(() => {}); // the message step supersedes it
    emit({ type: "message", message: dto });
    cp.leafId = row.id;

    const calls = b.toolCalls;
    if (calls.length) {
      for (const c of calls) await appendStep(db, runId, "tool_call", { callId: c.id, name: c.name, args: c.args });
      cp.pending = { calls, results: {}, argErrors: b.argErrors.size ? Object.fromEntries(b.argErrors) : undefined };
      await saveCp();
      continue;
    }
    // ---------- end-of-run check: open plan items + unverified code / config changes + project file sync ----------
    // ONE notice (a `system` row: shown as a notice in the UI, sent to the model as a user-side message) with ONE shared
    // budget of MAX_RUN_NOTICES per run, only while the step cap leaves a step for it; the extra model step counts against
    // the cap like any other. The file-sync reminder on its own is exactly the 0.2.0 notice (and still at most once per
    // run). When the budget is used up and something is still open, a summary is shown in the chat (never sent to the
    // model) and the run completes.
    {
      const gs = cp.guards ?? {};
      const check: RunCheck = {
        openItems: guardCfg.planReminder && gs.planned ? openTodos(await conversationTodos(db, conversationId)).map((i) => i.content) : [],
        unverified: guardCfg.verifyChanges ? gs.unverified ?? [] : [],
        external: fileSyncGuard && cp.fileSync?.external?.length && !cp.fileSync.nudged ? cp.fileSync.external : [],
      };
      const used = gs.notices ?? 0;
      if (hasOpen(check) && used < MAX_RUN_NOTICES && stepCount - capBase.steps < stepLimit) {
        const syncOnly = !check.openItems.length && !check.unverified.length;
        const kind = syncOnly ? RUN_NOTICE_FILE_SYNC : RUN_NOTICE_RUN_CHECK;
        const text = syncOnly ? pt(AGENT_RULES_LOCALE, "prompt.agent.loop.fileSyncNudge", { tools: check.external.join(", ") }) : runCheckText(check);
        if (check.external.length) cp.fileSync = { ...cp.fileSync, nudged: true };
        cp.guards = { ...gs, notices: used + 1 };
        const detail = checkDetail(check);
        const note = await insertMessage(db, { conversationId, parentId: cp.leafId, role: "system", parts: [syncOnly ? { type: "text", text, notice: kind } : { type: "text", text, notice: kind, check: detail }], runId });
        const noteDto = toMessageDTO(note);
        await appendStep(db, runId, "notice", syncOnly ? { notice: kind, tools: check.external } : { notice: kind, check: detail });
        await appendStep(db, runId, "message", { message: noteDto });
        emit({ type: "message", message: noteDto });
        cp.leafId = note.id;
        await saveCp();
        progressed = true;
        continue;
      }
      if (used >= MAX_RUN_NOTICES && !gs.summarized) {
        const left: RunCheck = { ...check, external: fileSyncGuard ? cp.fileSync?.external ?? [] : [] };
        if (hasOpen(left)) {
          cp.guards = { ...gs, summarized: true };
          const detail = checkDetail(left);
          const note = await insertMessage(db, { conversationId, parentId: cp.leafId, role: "system", parts: [{ type: "text", text: runSummaryText(left), notice: RUN_NOTICE_RUN_SUMMARY, check: detail }], runId });
          const noteDto = toMessageDTO(note);
          await appendStep(db, runId, "notice", { notice: RUN_NOTICE_RUN_SUMMARY, check: detail });
          await appendStep(db, runId, "message", { message: noteDto });
          emit({ type: "message", message: noteDto });
          cp.leafId = note.id;
        }
      }
    }
    return finalize("completed", b.finish ?? "stop");
  }
}

/** The non-empty parts of an end-of-run check (stored on the notice for the UI). */
function checkDetail(c: RunCheck): RunCheckDetail {
  return {
    ...(c.openItems.length ? { openItems: c.openItems } : {}),
    ...(c.unverified.length ? { unverified: c.unverified } : {}),
    ...(c.external.length ? { external: c.external } : {}),
  };
}

/** Reasoning text of an assistant message (for the live partial). */
function reasoningOf(parts: Part[]): string {
  return parts.flatMap((p) => (p.type === "reasoning" ? [p.text] : [])).join("");
}

/** Interval between writes of a background step's live text (one write in flight at most). */
export const PARTIAL_FLUSH_MS = 400;

/**
 * Throttled writer of `runs.partial` for one model step. Text and reasoning accumulate in memory and are written at most
 * every PARTIAL_FLUSH_MS; `stop()` flushes what is left. A step that is cut and redone simply starts a new partial.
 */
function partialWriter(db: AgentEnv["database"], runId: string, base: number) {
  let text = "";
  let reasoning = "";
  let dirty = false;
  let inflight: Promise<void> | null = null;
  const flush = () => {
    if (!dirty || inflight) return;
    dirty = false;
    inflight = setPartial(db, runId, { base, text, reasoning })
      .catch(() => {})
      .finally(() => {
        inflight = null;
      });
  };
  const timer = setInterval(flush, PARTIAL_FLUSH_MS);
  return {
    push(ev: { type: string; text?: string }) {
      if (ev.type === "text-delta" && ev.text) {
        text += ev.text;
        dirty = true;
      } else if (ev.type === "reasoning-delta" && ev.text) {
        reasoning += ev.text;
        dirty = true;
      }
    },
    async stop() {
      clearInterval(timer);
      if (inflight) await inflight;
      flush();
      if (inflight) await inflight;
    },
  };
}

/**
 * Run segments back-to-back until the run leaves `paused` or the overall budget is used up
 * (background mode). Returns the last outcome; `paused` means the caller should re-trigger.
 */
export async function driveRun(env: AgentEnv, runId: string, budget: SegmentBudget, emit?: (e: AgentEvent) => void): Promise<SegmentOutcome> {
  const t0 = Date.now();
  for (;;) {
    const left = (ms: number | undefined) => (ms === undefined ? undefined : Math.max(0, ms - (Date.now() - t0)));
    const o = await runSegment(env, runId, { softMs: left(budget.softMs)!, hardMs: left(budget.hardMs), emit });
    if (o.status !== "paused" || o.reason === "busy") return o;
    if (Date.now() - t0 >= budget.softMs) return o;
  }
}
