/**
 * Task planning + agent guards (0.3.0, agent/guards.ts): settings, the plan gate (auto / always, earlier unfinished
 * plans), plan review, the todo tool upgrade, "# Current plan", the four guards, the merged end-of-run check with its
 * shared budget, per-run switch-offs, and a no-deadlock matrix over every combination of settings.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { AgentEvent } from "../../shared/src/index";
import { RUN_NOTICE_FILE_SYNC, RUN_NOTICE_RUN_CHECK, RUN_NOTICE_RUN_SUMMARY } from "../../shared/src/index";
import { conversations, toolApprovals } from "../src/db/schema";
import { builtinRegistry, type Tool } from "../src/agent/tools";
import { callKey, failureBlockError, GUARDS_DISABLED, needsPlan, placeholderLine, resolveRunGuards, type RunGuards } from "../src/agent/guards";
import { DEFAULT_GUARDS } from "../../shared/src/index";
import promptsEn from "../src/i18n/prompts.en";
import { Harness, callsReply, convOf, lastEvent, runIdOf, textReply } from "./harness";
import { McpMock } from "./mcp-mock";
import { S3Mock } from "./s3-mock";

let flakyCalls = 0;
const flaky: Tool = {
  name: "flaky",
  description: "always fails",
  risk: "read",
  parameters: { type: "object", properties: { n: { type: "integer" } } },
  async execute() {
    flakyCalls++;
    throw new Error("upstream unavailable");
  },
};

const s3 = new S3Mock();
const h = new Harness({ deps: { s3Fetch: s3.fetch }, tools: builtinRegistry().register(flaky) });
const mcp = new McpMock("https://sbx.test");
mcp.tools = [{ name: "write_file", description: "write a file in the sandbox", handler: () => ({ content: [{ type: "text", text: "written" }] }) }];
const W = "mcp__sbx__write_file";
let pid: string;

const BIG = Array.from({ length: 120 }, (_, i) => `line ${i}: ${"x".repeat(20)}`).join("\n"); // > 2 KB
const trailingTools = (body: any) => {
  const out: any[] = [];
  for (let i = body.messages.length - 1; i >= 0 && body.messages[i].role === "tool"; i--) out.unshift(body.messages[i]);
  return out;
};
const toolTexts = (body: any): string[] => trailingTools(body).map((m: any) => String(m.content));
const lastUser = (body: any) => body.messages[body.messages.length - 1];
const sysOf = (body: any) => body.messages[0].content as string;
const notices = (evs: AgentEvent[]) => evs.filter((e) => e.type === "message" && e.message.role === "system").map((e: any) => e.message.parts[0]);
const PLAN = (content = "do it", status = "in_progress") => ({ id: "t1", name: "todo", args: { items: [{ id: "a", content, status }] } });
const c = () => h.client();

async function settings(body: Record<string, unknown>) {
  expect((await c().req("PUT", "/settings/agent", body)).status).toBe(200);
}

beforeAll(async () => {
  await h.setup();
  h.routes.push(mcp.route);
  expect((await c().req("PUT", "/permissions/mode", { scope: "global", mode: "full" })).status).toBe(200);
  expect((await c().post("/mcp/servers", { name: "sbx", url: "https://sbx.test/mcp" })).status).toBeLessThan(300);
  pid = (await c().post("/projects", { name: "guards" })).body.id;
});
afterAll(() => h.teardown());
beforeEach(async () => {
  h.script = [];
  h.llmBodies = [];
  flakyCalls = 0;
  await h.t.database.query(`DELETE FROM settings WHERE key IN ('task_planning','plan_approval','guards','project_file_sync','max_steps','full_mode_caps')`);
  await h.t.database.query(`UPDATE projects SET task_planning = NULL, enabled_tools = NULL`);
});

describe("settings", () => {
  it("defaults, validation and the per-project override", async () => {
    const s = (await c().get("/settings/agent")).body;
    expect(s).toMatchObject({ taskPlanning: "auto", planApproval: false, guards: DEFAULT_GUARDS });
    expect((await c().req("PUT", "/settings/agent", { taskPlanning: "sometimes" })).status).toBe(400);
    expect((await c().req("PUT", "/settings/agent", { planApproval: "yes" })).status).toBe(400);
    expect((await c().req("PUT", "/settings/agent", { guards: { truncation: "no" } })).status).toBe(400);
    await settings({ taskPlanning: "always", planApproval: true, guards: { truncation: false } });
    expect((await c().get("/settings/agent")).body).toMatchObject({ taskPlanning: "always", planApproval: true, guards: { ...DEFAULT_GUARDS, truncation: false } });
    expect((await c().get(`/projects/${pid}`)).body.taskPlanning).toBeNull();
    expect((await c().req("PATCH", `/projects/${pid}`, { taskPlanning: "never" })).status).toBe(400);
    expect((await c().req("PATCH", `/projects/${pid}`, { taskPlanning: "off" })).body.taskPlanning).toBe("off");
    expect((await c().req("PATCH", `/projects/${pid}`, { taskPlanning: null })).body.taskPlanning).toBeNull();
  });
});

describe("plan gate", () => {
  it("auto: a project file write is refused (English) until this run wrote a plan; reads are never blocked", async () => {
    h.script = [
      callsReply([{ id: "w1", name: "file_write", args: { path: "a.txt", content: "x" } }, { id: "l1", name: "file_list", args: {} }]),
      callsReply([PLAN()]),
      callsReply([{ id: "w2", name: "file_write", args: { path: "a.txt", content: "x" } }]),
      callsReply([{ id: "t2", name: "todo", args: { update: [{ id: "a", status: "done", verification: "a.txt written (ok)" }] } }]),
      textReply("done"),
    ];
    const r = await h.chat({ content: "write a.txt", projectId: pid });
    expect(lastEvent(r.events)).toMatchObject({ status: "completed" });
    const [blocked, listed] = toolTexts(h.llmBodies[1]);
    expect(blocked).toContain("Blocked by task planning: file_write changes state");
    expect(listed).not.toContain("Blocked");
    expect(toolTexts(h.llmBodies[3])[0]).toContain('"ok":true');
    // the rule is in the system prompt; the plan shows as "# Current plan" while it has open items
    expect(sysOf(h.llmBodies[0])).toContain("# Task planning\nBefore you change anything");
    expect(sysOf(h.llmBodies[2])).toContain("# Current plan\n1. [~] (a) do it");
    expect(sysOf(h.llmBodies[2])).not.toContain("isn't confirmed for this run");
  });

  it("a plan in the same batch counts (todo runs first); the refusal comes before the permission prompt", async () => {
    await c().req("PATCH", `/projects/${pid}`, { permissionMode: "normal" });
    try {
      h.script = [callsReply([{ id: "w1", name: "file_write", args: { path: "b.txt", content: "x" } }])];
      const r1 = await h.chat({ content: "go", projectId: pid });
      // no approval card: the plan gate answered first
      expect(r1.events.some((e) => e.type === "approval-required")).toBe(false);
      h.script = [textReply("ok")];
      await h.chat({ runId: runIdOf(r1.events), action: "continue" }).catch(() => {});
      h.script = [callsReply([{ id: "w2", name: "file_write", args: { path: "b.txt", content: "x" } }, PLAN()])];
      const r2 = await h.chat({ content: "go", projectId: pid });
      expect(lastEvent(r2.events)).toMatchObject({ status: "waiting_approval" });
      const appr = (r2.events.find((e) => e.type === "approval-required") as any).approvals;
      expect(appr.map((a: any) => a.toolName)).toEqual(["file_write"]);
    } finally {
      await c().req("PATCH", `/projects/${pid}`, { permissionMode: null });
    }
  });

  it("always: any tool that isn't read-only needs a plan (memory_save); auto doesn't gate it", async () => {
    h.script = [callsReply([{ id: "m1", name: "memory_save", args: { content: "likes tea" } }]), textReply("ok")];
    await h.chat({ content: "remember" });
    expect(toolTexts(h.llmBodies[1])[0]).not.toContain("Blocked by task planning");
    await settings({ taskPlanning: "always" });
    h.llmBodies = [];
    h.script = [callsReply([{ id: "m1", name: "memory_save", args: { content: "likes tea" } }, { id: "g1", name: "get_time", args: {} }]), textReply("ok")];
    await h.chat({ content: "remember" });
    const [m, g] = toolTexts(h.llmBodies[1]);
    expect(m).toContain("Blocked by task planning: memory_save");
    expect(g).not.toContain("Blocked");
    expect(sysOf(h.llmBodies[0])).toContain("Before you call any tool that isn't read-only");
  });

  it("an unfinished plan from an earlier run must be confirmed (resent / updated) before it counts", async () => {
    h.script = [callsReply([PLAN("step one", "in_progress")]), textReply("planned")];
    const r1 = await h.chat({ content: "plan", projectId: pid });
    const conv = convOf(r1.events);
    h.llmBodies = [];
    h.script = [
      callsReply([{ id: "w1", name: "file_write", args: { path: "c.txt", content: "x" } }]),
      callsReply([{ id: "u1", name: "todo", args: { update: [{ index: 1, status: "in_progress" }] } }]),
      callsReply([{ id: "w2", name: "file_write", args: { path: "c.txt", content: "x" } }]),
      callsReply([{ id: "u2", name: "todo", args: { update: [{ id: "a", status: "done", verification: "c.txt written" }] } }]),
      textReply("done"),
    ];
    const r2 = await h.chat({ content: "continue", conversationId: conv });
    expect(lastEvent(r2.events)).toMatchObject({ status: "completed" });
    expect(sysOf(h.llmBodies[0])).toContain("# Current plan\n1. [~] (a) step one\nThis plan comes from an earlier run");
    expect(toolTexts(h.llmBodies[1])[0]).toContain("unfinished plan from an earlier run");
    expect(toolTexts(h.llmBodies[3])[0]).toContain('"ok":true');
    expect(sysOf(h.llmBodies[4])).not.toContain("# Current plan"); // all done
    // the messages endpoint carries the list for the To-do panel
    const m = await c().get(`/conversations/${conv}/messages`);
    expect(m.body.todos).toEqual([{ id: "a", content: "step one", status: "done", verification: "c.txt written" }]);
  });

  it("off (also per project): nothing is gated and no plan sections are added", async () => {
    await c().req("PATCH", `/projects/${pid}`, { taskPlanning: "off" });
    h.script = [callsReply([{ id: "w1", name: "file_write", args: { path: "d.txt", content: "x" } }]), textReply("ok")];
    await h.chat({ content: "go", projectId: pid });
    expect(toolTexts(h.llmBodies[1])[0]).toContain('"ok":true');
    expect(sysOf(h.llmBodies[0])).not.toContain("# Task planning");
  });
});

describe("plan review (planApproval)", () => {
  it("pauses after the first plan, holds the batch's writes; changes → revise; approve → run", async () => {
    await settings({ planApproval: true });
    h.script = [callsReply([PLAN("v1"), { id: "w1", name: "file_write", args: { path: "e.txt", content: "x" } }, { id: "l1", name: "file_list", args: {} }])];
    const r1 = await h.chat({ content: "go", projectId: pid });
    const runId = runIdOf(r1.events);
    expect(lastEvent(r1.events)).toMatchObject({ status: "waiting_approval" });
    const appr = (r1.events.find((e) => e.type === "approval-required") as any).approvals;
    expect(appr).toHaveLength(1);
    expect(appr[0]).toMatchObject({ kind: "plan", toolName: "todo", toolCallId: "t1", args: { items: [{ id: "a", content: "v1", status: "in_progress" }] } });
    // a plan review is answered with /plan only
    expect((await c().post(`/runs/${runId}/approvals`, { toolCallId: "t1", decision: "allow_once" })).status).toBe(400);
    expect((await c().post(`/runs/${runId}/plan`, { toolCallId: "t1", changes: "  " })).status).toBe(400);
    const d = await c().post(`/runs/${runId}/plan`, { toolCallId: "t1", changes: "add a test step" });
    expect(d.body).toMatchObject({ status: "paused", resume: true, remaining: [] });
    h.script = [callsReply([{ id: "t2", name: "todo", args: { items: [{ content: "v2", status: "in_progress" }, { content: "test", status: "pending" }] } }])];
    const r2 = await h.chat({ runId, action: "continue" });
    const results = toolTexts(h.llmBodies[1]);
    expect(JSON.parse(results[0])).toMatchObject({ approved: false, changesRequested: "add a test step" });
    expect(results[1]).toContain("Not run: this call was held while the plan was under review");
    expect(results[2]).toContain('"count"'); // the read in the same batch ran
    // the revised plan is reviewed again
    expect(lastEvent(r2.events)).toMatchObject({ status: "waiting_approval" });
    expect((await c().post(`/runs/${runId}/plan`, { toolCallId: "t2", approve: true })).body.resume).toBe(true);
    h.script = [callsReply([{ id: "w2", name: "file_write", args: { path: "e.txt", content: "x" } }]), callsReply([{ id: "t3", name: "todo", args: { update: [{ index: 1, status: "done", verification: "wrote e.txt" }, { index: 2, status: "done", verification: "n/a" }] } }]), textReply("done")];
    const r3 = await h.chat({ runId, action: "continue" });
    expect(lastEvent(r3.events)).toMatchObject({ status: "completed" });
    expect(JSON.parse(toolTexts(h.llmBodies[2])[0])).toMatchObject({ approved: true });
    expect(toolTexts(h.llmBodies[3])[0]).toContain('"ok":true');
    const rows = await h.t.database.db.select().from(toolApprovals).where(eq(toolApprovals.runId, runId));
    expect(rows.filter((x) => x.kind === "plan").map((x) => x.status)).toEqual(["denied", "approved"]);
  });

  it("non-interactive runs (scheduled / console / API) never pause", async () => {
    await settings({ planApproval: true });
    const g = resolveRunGuards({ planning: "auto", approval: true, guards: DEFAULT_GUARDS }, { mode: "full", projectId: pid, interactive: false, usable: () => true });
    expect(g.approval).toBe(false);
    expect(g.planning).toBe("auto");
  });
});

describe("todo tool", () => {
  it("one in_progress, done needs verification (also with planning off), update by id / index, old lists still read", async () => {
    await settings({ taskPlanning: "off" });
    h.script = [
      callsReply([{ id: "a", name: "todo", args: { items: [{ content: "x", status: "in_progress" }, { content: "y", status: "in_progress" }] } }]),
      callsReply([{ id: "b", name: "todo", args: { items: [{ content: "x", status: "done" }] } }]),
      callsReply([{ id: "c", name: "todo", args: { items: [{ id: "k", content: "x", status: "pending" }, { content: "y", status: "pending" }] } }]),
      callsReply([{ id: "d", name: "todo", args: { update: [{ id: "k", status: "in_progress" }, { index: 2, content: "y2" }] } }]),
      callsReply([{ id: "e", name: "todo", args: { update: [{ index: 9, status: "done" }] } }]),
      textReply("ok"),
    ];
    const r = await h.chat({ content: "go" });
    expect(toolTexts(h.llmBodies[1])[0]).toContain("At most one item can be in_progress");
    expect(toolTexts(h.llmBodies[2])[0]).toContain("without a verification");
    expect(JSON.parse(toolTexts(h.llmBodies[4])[0]).items).toEqual([{ id: "k", content: "x", status: "in_progress" }, { content: "y2", status: "pending" }]);
    expect(toolTexts(h.llmBodies[5])[0]).toContain("No item at index 9");
    // a 0.2.0 list (no ids / verification, unknown status) still reads
    const conv = convOf(r.events);
    await h.t.database.db.update(conversations).set({ todos: [{ content: "old", status: "done" }, { content: "older", status: "??" } as any] }).where(eq(conversations.id, conv));
    h.llmBodies = [];
    h.script = [callsReply([{ id: "f", name: "todo", args: {} }]), textReply("ok")];
    await h.chat({ content: "read", conversationId: conv });
    expect(JSON.parse(toolTexts(h.llmBodies[1])[0]).items).toEqual([{ content: "old", status: "done" }, { content: "older", status: "pending" }]);
  });

  it("sub-agents can't call todo", async () => {
    h.script = [
      callsReply([{ id: "s1", name: "subagent", args: { task: "research" } }]),
      (body: any) => {
        expect(body.tools.map((t: any) => t.function.name)).not.toContain("todo");
        return callsReply([{ id: "x", name: "todo", args: { items: [{ content: "sneaky", status: "pending" }] } }]);
      },
      textReply("sub done"),
      textReply("ok"),
    ];
    const r = await h.chat({ content: "go" });
    expect(lastEvent(r.events)).toMatchObject({ status: "completed" });
    const [row] = await h.t.database.db.select({ t: conversations.todos }).from(conversations).where(eq(conversations.id, convOf(r.events)));
    expect(row.t).toBeNull();
  });
});

describe("file guards", () => {
  it("read before overwrite / edit: the model's own writes and earlier reads count; a new conversation must read first", async () => {
    await settings({ taskPlanning: "off" });
    h.script = [
      callsReply([{ id: "w1", name: "file_write", args: { path: "notes.txt", content: "v1" } }]),
      callsReply([{ id: "w2", name: "file_write", args: { path: "notes.txt", content: "v2" } }]), // own write counts
      textReply("ok"),
    ];
    await h.chat({ content: "go", projectId: pid });
    expect(toolTexts(h.llmBodies[2])[0]).toContain('"ok":true');
    h.llmBodies = [];
    h.script = [
      callsReply([{ id: "e1", name: "file_edit", args: { path: "notes.txt", old_string: "v2", new_string: "v3" } }]),
      callsReply([{ id: "r1", name: "file_read", args: { path: "notes.txt" } }]),
      callsReply([{ id: "e2", name: "file_edit", args: { path: "notes.txt", old_string: "v2", new_string: "v3" } }]),
      callsReply([{ id: "w3", name: "file_write", args: { path: "fresh.txt", content: "new files need no read" } }]),
      textReply("ok"),
    ];
    await h.chat({ content: "edit", projectId: pid });
    expect(toolTexts(h.llmBodies[1])[0]).toContain("notes.txt already exists and you haven't read it in this conversation");
    expect(toolTexts(h.llmBodies[3])[0]).toContain('"ok":true');
    expect(toolTexts(h.llmBodies[4])[0]).toContain('"ok":true');
  });

  it("truncation: big shrink or placeholder lines need allowShrink + reason; with read-before-write it's ONE combined error", async () => {
    await settings({ taskPlanning: "off" });
    h.script = [callsReply([{ id: "w1", name: "file_write", args: { path: "big.txt", content: BIG } }]), textReply("ok")];
    await h.chat({ content: "go", projectId: pid });
    h.llmBodies = [];
    h.script = [
      callsReply([{ id: "w2", name: "file_write", args: { path: "big.txt", content: "short" } }]),
      callsReply([{ id: "r1", name: "file_read", args: { path: "big.txt" } }]),
      callsReply([{ id: "w3", name: "file_write", args: { path: "big.txt", content: `${BIG.slice(0, 2000)}\n// ... rest unchanged` } }]),
      callsReply([{ id: "w4", name: "file_write", args: { path: "big.txt", content: "short", allowShrink: true } }]),
      callsReply([{ id: "w5", name: "file_write", args: { path: "big.txt", content: "short", allowShrink: true, reason: "the user asked to reset it" } }]),
      textReply("ok"),
    ];
    await h.chat({ content: "shrink", projectId: pid });
    const combined = toolTexts(h.llmBodies[1])[0];
    expect(combined.match(/Blocked by the file guards/g)).toHaveLength(1);
    expect(combined).toContain("haven't read it");
    expect(combined).toContain("would shrink big.txt from");
    const ph = toolTexts(h.llmBodies[3])[0];
    expect(ph).toContain('placeholder line instead of real content: "// ... rest unchanged"');
    expect(toolTexts(h.llmBodies[4])[0]).toContain("allowShrink: true and a short reason");
    expect(toolTexts(h.llmBodies[5])[0]).toContain('"ok":true');
  });

  it("placeholder detection ignores lines the file already had", () => {
    expect(placeholderLine("a\n// ... rest unchanged\nb")).toBe("// ... rest unchanged");
    expect(placeholderLine("# ... existing code ...")).toBe("# ... existing code ...");
    expect(placeholderLine("/* rest of the file unchanged */")).toBe("/* rest of the file unchanged */");
    expect(placeholderLine("const a = [1, 2, 3];\n// ... rest unchanged", "// ... rest unchanged")).toBeNull();
    expect(placeholderLine("console.log('...');\nreturn x;")).toBeNull();
  });
});

describe("repeated failures", () => {
  it("the same call failing 3 times is blocked; the same error 3 in a row blocks the tool until any success", async () => {
    h.script = [
      callsReply([{ id: "f1", name: "flaky", args: { n: 1 } }]),
      callsReply([{ id: "f2", name: "flaky", args: { n: 1 } }]),
      callsReply([{ id: "f3", name: "flaky", args: { n: 1 } }]),
      callsReply([{ id: "f4", name: "flaky", args: { n: 1 } }]),
      callsReply([{ id: "f5", name: "flaky", args: { n: 2 } }]), // other args, same error: streak of 3 → blocked
      callsReply([{ id: "g", name: "get_time", args: {} }]), // any success resets the streak
      callsReply([{ id: "f6", name: "flaky", args: { n: 3 } }]),
      callsReply([{ id: "r1", name: "file_read", args: { path: "nope.txt" } }, { id: "t1", name: "todo", args: { update: [{ index: 1 }] } }]),
      callsReply([{ id: "r2", name: "file_read", args: { path: "nope.txt" } }, { id: "t2", name: "todo", args: { update: [{ index: 1 }] } }]),
      callsReply([{ id: "r3", name: "file_read", args: { path: "nope.txt" } }, { id: "t3", name: "todo", args: { update: [{ index: 1 }] } }]),
      callsReply([{ id: "r4", name: "file_read", args: { path: "nope.txt" } }, { id: "t4", name: "todo", args: { update: [{ index: 1 }] } }]),
      textReply("giving up"),
    ];
    const r = await h.chat({ content: "go", projectId: pid });
    expect(lastEvent(r.events)).toMatchObject({ status: "completed" });
    expect(toolTexts(h.llmBodies[3])[0]).toContain("upstream unavailable");
    expect(toolTexts(h.llmBodies[4])[0]).toContain("this exact flaky call has already failed 3 times");
    expect(toolTexts(h.llmBodies[5])[0]).toContain("flaky failed with the same error 3 times in a row");
    expect(toolTexts(h.llmBodies[7])[0]).toContain("upstream unavailable"); // unblocked after get_time
    expect(flakyCalls).toBe(4);
    // file_read and todo are never blocked, however often they fail
    for (const k of [8, 9, 10, 11]) for (const t of toolTexts(h.llmBodies[k])) expect(t).not.toContain("Blocked");
  });

  it("guard refusals don't count as failures", async () => {
    h.script = [1, 2, 3, 4].map((i) => callsReply([{ id: `w${i}`, name: "file_write", args: { path: "x.txt", content: "x" } }])).concat([textReply("ok")]);
    await h.chat({ content: "go", projectId: pid });
    expect(toolTexts(h.llmBodies[4])[0]).toContain("Blocked by task planning");
  });

  it("unit: todo / ask_user / file_read / file_list are exempt", () => {
    const g: RunGuards = { ...GUARDS_DISABLED, repeatedFailures: true };
    const s = { fails: Object.fromEntries(["todo", "ask_user", "file_read", "file_list"].map((n) => [callKey(n, {}), 9])), streak: { tool: "file_read", error: "e", count: 9 } };
    for (const n of ["todo", "ask_user", "file_read", "file_list"]) expect(failureBlockError(g, s, { name: n, args: {} })).toBeNull();
    const reg = builtinRegistry();
    const all: RunGuards = { ...GUARDS_DISABLED, planning: "always" };
    for (const n of ["todo", "ask_user", "file_read", "file_list"]) expect(needsPlan(all, reg.get(n)!, {})).toBe(false);
  });
});

describe("end-of-run check", () => {
  it("unverified code change: ONE notice, the model reads it back, then completes", async () => {
    await settings({ taskPlanning: "off" });
    h.script = [
      callsReply([{ id: "w1", name: "file_write", args: { path: "src/app.js", content: "console.log(1)" } }]),
      textReply("done"),
      callsReply([{ id: "r1", name: "file_read", args: { path: "src/app.js" } }]),
      textReply("verified"),
    ];
    const r = await h.chat({ content: "code", projectId: pid });
    expect(lastEvent(r.events)).toMatchObject({ status: "completed" });
    const n = notices(r.events);
    expect(n).toHaveLength(1);
    expect(n[0]).toMatchObject({ notice: RUN_NOTICE_RUN_CHECK, check: { unverified: ["src/app.js"] } });
    expect(lastUser(h.llmBodies[2]).content).toContain("[System notice: end-of-run check.");
    expect(h.llmBodies).toHaveLength(4);
  });

  it("plan items + unverified + file sync merge into ONE notice; budget 2; then a chat-only summary", async () => {
    h.script = [
      callsReply([{ id: "t1", name: "todo", args: { items: [{ content: "write app", status: "in_progress" }, { content: "test app", status: "pending" }] } }]),
      callsReply([{ id: "w1", name: "file_write", args: { path: "src/b.js", content: "x" } }, { id: "m1", name: W, args: {} }]),
      textReply("done 1"),
      textReply("done 2"),
      textReply("done 3"),
    ];
    const r = await h.chat({ content: "go", projectId: pid });
    expect(lastEvent(r.events)).toMatchObject({ status: "completed" });
    expect(h.llmBodies).toHaveLength(5);
    const n = notices(r.events);
    expect(n.map((x: any) => x.notice)).toEqual([RUN_NOTICE_RUN_CHECK, RUN_NOTICE_RUN_CHECK, RUN_NOTICE_RUN_SUMMARY]);
    expect(n[0].check).toEqual({ openItems: ["write app", "test app"], unverified: ["src/b.js"], external: [W] });
    const first = lastUser(h.llmBodies[3]).content as string;
    expect(first.match(/\[System notice/g)).toHaveLength(1);
    expect(first).toContain("Your plan still has open items");
    expect(first).toContain("haven't verified them since: src/b.js");
    expect(first).toContain(`(${W})`);
    // the file-sync part is used once; the second notice has the rest
    expect(n[1].check.external).toBeUndefined();
    // the summary never reaches the model
    h.llmBodies = [];
    h.script = [textReply("next")];
    await h.chat({ content: "thanks", conversationId: convOf(r.events) });
    expect(JSON.stringify(h.llmBodies[0].messages)).not.toContain("Run summary");
  });

  it("file sync alone (plan finished) is exactly the 0.2.0 notice", async () => {
    h.script = [
      callsReply([{ id: "t1", name: "todo", args: { items: [{ content: "sync", status: "done", verification: "n/a" }] } }]),
      callsReply([{ id: "m1", name: W, args: {} }]),
      textReply("done"),
      textReply("nothing to sync"),
    ];
    const r = await h.chat({ content: "go", projectId: pid });
    const n = notices(r.events);
    expect(n).toHaveLength(1);
    expect(n[0].notice).toBe(RUN_NOTICE_FILE_SYNC);
    expect(n[0].check).toBeUndefined();
    expect(n[0].text).toBe(promptsEn["prompt.agent.loop.fileSyncNudge"].replace("{tools}", W));
  });

  it("no notice when the step cap leaves no step", async () => {
    await settings({ taskPlanning: "off", fullModeCaps: { maxSteps: 2, maxTokens: null, maxCostUsd: null } });
    h.script = [callsReply([{ id: "w1", name: "file_write", args: { path: "src/c.js", content: "x" } }]), textReply("done")];
    const r = await h.chat({ content: "go", projectId: pid });
    expect(lastEvent(r.events)).toMatchObject({ status: "completed", reason: "stop" });
    expect(notices(r.events)).toHaveLength(0);
  });
});

describe("per-run switch-offs", () => {
  const facts = (over: Partial<Parameters<typeof resolveRunGuards>[1]> = {}) => ({ mode: "full" as const, projectId: "p", interactive: true, usable: () => true, ...over });
  const all = { planning: "always" as const, approval: true, guards: DEFAULT_GUARDS };
  it("plan mode, todo / file_read unusable, no project", () => {
    expect(resolveRunGuards(all, facts({ mode: "plan" }))).toMatchObject({ planning: "off", approval: false, readBeforeWrite: false, truncation: false, verifyChanges: false, planReminder: false });
    expect(resolveRunGuards(all, facts({ usable: (n) => n !== "todo" }))).toMatchObject({ planning: "off", approval: false, planReminder: false, readBeforeWrite: true });
    expect(resolveRunGuards(all, facts({ usable: (n) => n !== "file_read" }))).toMatchObject({ planning: "always", readBeforeWrite: false, verifyChanges: false, truncation: true });
    expect(resolveRunGuards(all, facts({ projectId: null }))).toMatchObject({ readBeforeWrite: false, truncation: false, verifyChanges: false });
  });

  it("todo disabled for the project: writes go through without a plan", async () => {
    const tools = builtinRegistry().list().map((t) => t.name).filter((n) => n !== "todo");
    await c().req("PATCH", `/projects/${pid}`, { enabledTools: tools });
    h.script = [callsReply([{ id: "w1", name: "file_write", args: { path: "nt.txt", content: "x" } }]), textReply("ok")];
    await h.chat({ content: "go", projectId: pid });
    expect(toolTexts(h.llmBodies[1])[0]).toContain('"ok":true');
  });

  it("file_read denied by a rule: read-before-write is off", async () => {
    await settings({ taskPlanning: "off" });
    h.script = [callsReply([{ id: "w1", name: "file_write", args: { path: "rb.txt", content: "v1" } }]), textReply("ok")];
    await h.chat({ content: "go", projectId: pid });
    const pol = await c().post("/permissions/policies", { scope: "global", toolName: "file_read", action: "deny" });
    expect(pol.status).toBeLessThan(300);
    try {
      h.llmBodies = [];
      h.script = [callsReply([{ id: "w2", name: "file_write", args: { path: "rb.txt", content: "v2" } }]), textReply("ok")];
      await h.chat({ content: "again", projectId: pid });
      expect(toolTexts(h.llmBodies[1])[0]).toContain('"ok":true');
    } finally {
      await c().req("DELETE", `/permissions/policies/${pol.body.id}`);
    }
  });
});

/**
 * No deadlock: every combination of settings, with an obedient model that does what each refusal / notice asks, ends in
 * a bounded number of steps; todo, file_read and ask_user are never blocked.
 */
describe("no-deadlock matrix", () => {
  const combos: { planning: "off" | "auto" | "always"; approval: boolean; guards: boolean; mode: "full" | "plan"; cap: 25 | 3 }[] = [];
  for (const planning of ["off", "auto", "always"] as const)
    for (const approval of [false, true])
      for (const guards of [false, true])
        for (const mode of ["full", "plan"] as const)
          for (const cap of [25, 3] as const) combos.push({ planning, approval, guards, mode, cap });

  it("has 48 combinations", () => expect(combos).toHaveLength(48));

  /** Obedient model: ask once, write src/app.js (overwriting a file it has to read first), verify, finish the plan. */
  function obedient() {
    const st = { asked: false, wrote: false, verified: false, planned: false, finished: false, gaveUp: false, readFirst: false, steps: 0, writes: 0 };
    let n = 0;
    return (body: any) => {
      st.steps++;
      const last = lastUser(body);
      const results = toolTexts(body);
      let needPlan = false;
      for (const t of results) {
        if (/Blocked by task planning|Revise the plan|changesRequested|Not run: this call was held/.test(t)) needPlan = true;
        if (t.includes("Blocked by the file guards")) st.readFirst = true;
        if (/Permission denied|declined|is not enabled|Blocked: /.test(t) && !t.includes("file guards")) st.gaveUp = true;
        if (t.includes('"path":"src/app.js"') && t.includes('"ok":true')) st.wrote = true;
      }
      const id = () => `c${++n}`;
      if (body.messages.at(-1).role === "user" && String(last.content).includes("[System notice")) {
        const text = String(last.content);
        if (text.includes("open items")) return callsReply([{ id: id(), name: "todo", args: { items: [{ id: "w", content: "write app", status: "done", verification: "read it back" }] } }]);
        if (text.includes("haven't verified")) {
          st.verified = true;
          return callsReply([{ id: id(), name: "file_read", args: { path: "src/app.js" } }]);
        }
        return textReply("done after the check");
      }
      if (!st.asked) {
        st.asked = true;
        return callsReply([{ id: id(), name: "ask_user", args: { question: "go?" } }]);
      }
      if (needPlan) {
        st.planned = true;
        return callsReply([{ id: id(), name: "todo", args: { items: [{ id: "w", content: "write app", status: "in_progress" }] } }]);
      }
      if (st.readFirst) {
        st.readFirst = false;
        return callsReply([{ id: id(), name: "file_read", args: { path: "src/app.js" } }]);
      }
      if (!st.wrote && st.writes >= 3) st.gaveUp = true; // e.g. permission denied in plan mode: an obedient model stops trying
      if (!st.wrote && !st.gaveUp) {
        st.writes++;
        return callsReply([{ id: id(), name: "file_write", args: { path: "src/app.js", content: "console.log('new')" } }]);
      }
      if (st.wrote && !st.verified) {
        st.verified = true;
        return callsReply([{ id: id(), name: "file_read", args: { path: "src/app.js" } }]);
      }
      if (st.planned && !st.finished) {
        st.finished = true;
        return callsReply([{ id: id(), name: "todo", args: { update: [{ id: "w", status: "done", verification: "file_read shows the new content" }] } }]);
      }
      return textReply("all done");
    };
  }

  it("every combination finishes within bounded steps; todo / file_read / ask_user are never blocked", async () => {
    // the file exists already (so read-before-write applies), written in another conversation
    await settings({ taskPlanning: "off" });
    h.script = [callsReply([{ id: "seed", name: "file_write", args: { path: "src/app.js", content: "console.log('old')" } }]), textReply("seeded")];
    await h.chat({ content: "seed", projectId: pid });
    for (const k of combos) {
      const label = JSON.stringify(k);
      await settings({
        taskPlanning: k.planning, planApproval: k.approval,
        guards: { readBeforeWrite: k.guards, truncation: k.guards, repeatedFailures: k.guards, verifyChanges: k.guards },
        fullModeCaps: { maxSteps: k.cap, maxTokens: null, maxCostUsd: null }, maxSteps: k.cap,
      });
      h.llmBodies = [];
      const model = obedient();
      h.script = Array.from({ length: 40 }, () => model);
      let r = await h.chat({ content: `matrix ${label}`, projectId: pid, permissionMode: k.mode });
      let pauses = 0;
      while (lastEvent(r.events).type === "done" && (lastEvent(r.events) as any).status === "waiting_approval") {
        expect([label, ++pauses <= 6]).toEqual([label, true]);
        const runId = runIdOf(r.events);
        for (const a of (await c().get(`/runs/${runId}`)).body.approvals as any[]) {
          if (a.kind === "plan") await c().post(`/runs/${runId}/plan`, { toolCallId: a.toolCallId, approve: true });
          else if (a.kind === "question") await c().post(`/runs/${runId}/answers`, { toolCallId: a.toolCallId, answer: "yes" });
          else await c().post(`/runs/${runId}/approvals`, { toolCallId: a.toolCallId, decision: "allow_once" });
        }
        r = await h.chat({ runId, action: "continue" });
      }
      expect([label, lastEvent(r.events)]).toMatchObject([label, { type: "done", status: "completed" }]);
      expect([label, h.llmBodies.length <= 14]).toEqual([label, true]);
      // never blocked: every result of todo / file_read / ask_user calls
      const calls = new Map<string, string>();
      for (const b of h.llmBodies) for (const m of b.messages) {
        for (const tc of m.tool_calls ?? []) calls.set(tc.id, tc.function.name);
        const name = m.role === "tool" ? calls.get(m.tool_call_id) ?? "" : "";
        if (["todo", "file_read", "ask_user"].includes(name)) expect([label, name, /Blocked|Not run|held while/.test(String(m.content))]).toEqual([label, name, false]);
      }
      if (k.mode === "full" && k.cap === 25) {
        // with steps to spare the obedient model really did the work
        const [row] = await h.t.database.query<{ v: number }>(`SELECT max(version) AS v FROM files WHERE project_id = $1 AND path = 'src/app.js'`, [pid]);
        expect([label, Number(row.v) >= 1]).toEqual([label, true]);
      }
    }
  }, 240_000);
});
