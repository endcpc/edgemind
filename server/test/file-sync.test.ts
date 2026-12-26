/**
 * Project file-sync guard (agent/loop.ts): in a project conversation, a final answer after a tool that may have changed
 * files outside the project (MCP tool not marked read-only, http_request write, client-side tool, code_run files it
 * couldn't save) with no project file written since gets ONE run notice asking the model to sync the files back. The
 * system prompt of project conversations carries the "# Project files" rule. Both follow the `project_file_sync` setting.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { AgentEvent } from "../../shared/src/index";
import { RUN_NOTICE_FILE_SYNC } from "../../shared/src/index";
import { parseSse } from "../src/llm";
import { runs } from "../src/db/schema";
import type { Checkpoint, PendingTools } from "../src/agent/store";
import { trackFileSync } from "../src/agent/loop";
import { ToolRegistry, type Tool } from "../src/agent/tools";
import { httpRequestTool } from "../src/tools/http";
import { codeRunTool } from "../src/tools/code";
import { fileDeleteTool, fileEditTool, fileWriteTool } from "../src/tools/files";
import { mcpReadOnly } from "../src/mcp/service";
import { Harness, callsReply, convOf, lastEvent, runIdOf, textReply } from "./harness";
import { McpMock } from "./mcp-mock";
import { S3Mock } from "./s3-mock";

const s3 = new S3Mock();
const h = new Harness({ guardsOff: true, deps: { s3Fetch: s3.fetch } });
const mcp = new McpMock("https://sbx.test");
mcp.tools = [
  { name: "write_file", description: "write a file in the sandbox", handler: () => ({ content: [{ type: "text", text: "written" }] }) },
  { name: "read_file", description: "read a file in the sandbox", annotations: { readOnlyHint: true }, handler: () => ({ content: [{ type: "text", text: "hello" }] }) },
];
const W = "mcp__sbx__write_file";
const R = "mcp__sbx__read_file";
const NOTICE_HEAD = "[System notice: file sync check.";
let pid: string;

const lastMsg = (body: any) => body.messages[body.messages.length - 1];
const noticeEvents = (evs: AgentEvent[]) => evs.filter((e) => e.type === "message" && e.message.role === "system");
async function runRow(id: string) {
  const [r] = await h.t.database.db.select().from(runs).where(eq(runs.id, id));
  return r;
}
async function stepKinds(runId: string) {
  return (await h.t.database.query<{ kind: string }>(`SELECT kind FROM run_steps WHERE run_id = $1 ORDER BY seq`, [runId])).map((s) => s.kind);
}

/** POST /api/chat on an app with its own platform (segment budgets). */
async function chatOn(platform: Parameters<Harness["app"]>[0], body: Record<string, unknown>) {
  const app = h.app(platform);
  const headers: Record<string, string> = { "content-type": "application/json", cookie: [...h.cookies].map(([k, v]) => `${k}=${v}`).join("; "), "x-csrf-token": h.cookies.get("em_csrf")! };
  const res = await app.request("http://localhost/api/chat", { method: "POST", headers, body: JSON.stringify({ modelId: h.modelRowId, ...body }) }, h.env);
  const events: AgentEvent[] = [];
  for await (const e of parseSse(res.body!)) events.push(JSON.parse(e.data));
  return { status: res.status, events };
}

beforeAll(async () => {
  await h.setup();
  h.routes.push(mcp.route);
  const c = h.client();
  await c.req("PUT", "/permissions/mode", { scope: "global", mode: "full" });
  expect((await c.post("/mcp/servers", { name: "sbx", url: "https://sbx.test/mcp" })).status).toBeLessThan(300);
  pid = (await c.post("/projects", { name: "sync" })).body.id;
});
afterAll(() => h.teardown());
beforeEach(async () => {
  h.script = [];
  h.llmBodies = [];
  await h.t.database.query(`DELETE FROM settings WHERE key IN ('project_file_sync','max_steps','full_mode_caps')`);
});

describe("project file-sync guard", () => {
  it("system prompt: the English '# Project files' rule only in project conversations", async () => {
    h.script = [textReply("a")];
    await h.chat({ content: "in project", projectId: pid });
    const sys = h.llmBodies[0].messages[0].content as string;
    expect(sys).toContain("# Project files\nThis conversation belongs to a project.");
    expect(sys).toContain("file_write / file_edit");
    h.llmBodies = [];
    h.script = [textReply("b")];
    await h.chat({ content: "no project" });
    expect(h.llmBodies[0].messages[0].content).not.toContain("# Project files");
  });

  it("an external write followed by a final answer gets one sync notice; the model syncs and the run completes", async () => {
    h.script = [
      callsReply([{ id: "w1", name: W, args: { path: "/out/a.txt", content: "x" } }]),
      textReply("done in the sandbox"),
      callsReply([{ id: "f1", name: "file_write", args: { path: "a.txt", content: "x" } }]),
      textReply("synced a.txt"),
    ];
    const r = await h.chat({ content: "make a.txt", projectId: pid });
    expect(lastEvent(r.events)).toMatchObject({ type: "done", status: "completed" });
    expect(h.llmBodies).toHaveLength(4);
    // the notice reaches the model as a user-side message right after the premature final answer
    const nudge = lastMsg(h.llmBodies[2]);
    expect(nudge.role).toBe("user");
    expect(nudge.content).toContain(NOTICE_HEAD);
    expect(nudge.content).toContain(W);
    expect(h.llmBodies[2].messages.at(-2)).toMatchObject({ role: "assistant", content: "done in the sandbox" });
    // the UI sees it as a system notice message (step log + SSE)
    const notices = noticeEvents(r.events) as any[];
    expect(notices).toHaveLength(1);
    expect(notices[0].message.parts[0]).toMatchObject({ type: "text", notice: RUN_NOTICE_FILE_SYNC });
    const runId = runIdOf(r.events);
    const kinds = await stepKinds(runId);
    expect(kinds.filter((k) => k === "notice")).toHaveLength(1);
    const cp = (await runRow(runId)).checkpoint as Checkpoint;
    expect(cp.fileSync).toMatchObject({ nudged: true });
    expect(cp.fileSync?.external).toBeUndefined(); // disarmed by the file_write
    expect((await runRow(runId)).stepCount).toBe(4);
    // the next turn's history keeps the notice as a user-side message, but memory recall / titles never see it as the user
    const conv = convOf(r.events);
    h.llmBodies = [];
    h.script = [textReply("next")];
    await h.chat({ content: "thanks", conversationId: conv });
    const roles = h.llmBodies[0].messages.map((m: any) => m.role);
    expect(roles).toEqual(["system", "user", "assistant", "tool", "assistant", "user", "assistant", "tool", "assistant", "user"]);
    // conversation search doesn't match the notice text
    const found = await h.client().get(`/conversations?q=${encodeURIComponent("file sync check")}`);
    expect(JSON.stringify(found.body)).not.toContain(conv);
  });

  it("only once per run: a second premature answer finishes the run", async () => {
    h.script = [
      callsReply([{ id: "w1", name: W, args: {} }]),
      textReply("done"),
      textReply("nothing to sync: the sandbox file was scratch"),
    ];
    const r = await h.chat({ content: "go", projectId: pid });
    expect(lastEvent(r.events)).toMatchObject({ type: "done", status: "completed", reason: "stop" });
    expect(h.llmBodies).toHaveLength(3);
    expect(noticeEvents(r.events)).toHaveLength(1);
  });

  it("no notice when a project file write follows the external change", async () => {
    h.script = [
      callsReply([{ id: "w1", name: W, args: {} }]),
      callsReply([{ id: "f1", name: "file_write", args: { path: "b.txt", content: "y" } }]),
      textReply("done"),
    ];
    const r = await h.chat({ content: "go", projectId: pid });
    expect(lastEvent(r.events)).toMatchObject({ status: "completed" });
    expect(h.llmBodies).toHaveLength(3);
    expect(noticeEvents(r.events)).toHaveLength(0);
  });

  it("an external change in the same batch as a project write still counts as after it", async () => {
    h.script = [
      callsReply([{ id: "f1", name: "file_write", args: { path: "c.txt", content: "z" } }, { id: "w1", name: W, args: {} }]),
      textReply("done"),
      textReply("ok"),
    ];
    const r = await h.chat({ content: "go", projectId: pid });
    expect(noticeEvents(r.events)).toHaveLength(1);
  });

  it("read-only MCP tools (readOnlyHint) never trigger it", async () => {
    h.script = [callsReply([{ id: "r1", name: R, args: {} }]), textReply("read it")];
    const r = await h.chat({ content: "go", projectId: pid });
    expect(lastEvent(r.events)).toMatchObject({ status: "completed" });
    expect(h.llmBodies).toHaveLength(2);
    expect(noticeEvents(r.events)).toHaveLength(0);
  });

  it("never outside projects", async () => {
    h.script = [callsReply([{ id: "w1", name: W, args: {} }]), textReply("done")];
    const r = await h.chat({ content: "go" });
    expect(h.llmBodies).toHaveLength(2);
    expect(noticeEvents(r.events)).toHaveLength(0);
  });

  it("setting off: no notice and no system-prompt rule", async () => {
    const c = h.client();
    expect((await c.get("/settings/agent")).body.projectFileSync).toBe(true);
    expect((await c.req("PUT", "/settings/agent", { projectFileSync: "no" })).status).toBe(400);
    expect((await c.req("PUT", "/settings/agent", { projectFileSync: false })).status).toBe(200);
    expect((await c.get("/settings/agent")).body.projectFileSync).toBe(false);
    h.script = [callsReply([{ id: "w1", name: W, args: {} }]), textReply("done")];
    const r = await h.chat({ content: "go", projectId: pid });
    expect(h.llmBodies).toHaveLength(2);
    expect(noticeEvents(r.events)).toHaveLength(0);
    expect(h.llmBodies[0].messages[0].content).not.toContain("# Project files");
  });

  it("respects the step cap: no notice when the cap leaves no step for it", async () => {
    // full mode: the full-mode step cap is the run's step limit
    const caps = (maxSteps: number) => h.client().req("PUT", "/settings/agent", { fullModeCaps: { maxSteps, maxTokens: null, maxCostUsd: null } });
    await caps(2);
    h.script = [callsReply([{ id: "w1", name: W, args: {} }]), textReply("done")];
    const r = await h.chat({ content: "go", projectId: pid });
    expect(lastEvent(r.events)).toMatchObject({ type: "done", status: "completed", reason: "stop" });
    expect(noticeEvents(r.events)).toHaveLength(0);
    // with one step left, the notice step counts normally and the cap still ends the run
    h.llmBodies = [];
    await caps(3);
    h.script = [callsReply([{ id: "w2", name: W, args: {} }]), textReply("done"), callsReply([{ id: "w3", name: W, args: {} }]), textReply("never")];
    const r2 = await h.chat({ content: "go", projectId: pid });
    expect(noticeEvents(r2.events)).toHaveLength(1);
    expect(h.llmBodies).toHaveLength(3);
    expect(lastEvent(r2.events)).toMatchObject({ type: "done", status: "completed", reason: "full_mode_step_cap", limit: 3 });
    expect((await runRow(runIdOf(r2.events))).stepCount).toBe(3);
  });

  it("survives segment pauses: the flag is checkpointed and the notice is never repeated on resume", async () => {
    const platform = { name: "test" as const, segment: { softMs: 0 } };
    h.script = [callsReply([{ id: "w1", name: W, args: {} }]), textReply("done"), textReply("nothing needed syncing")];
    let r = await chatOn(platform, { content: "go", projectId: pid });
    const runId = runIdOf(r.events);
    const all: AgentEvent[] = [...r.events];
    let segments = 1;
    while (lastEvent(r.events).type === "continue") {
      r = await chatOn(platform, { runId, action: "continue" });
      all.push(...r.events);
      expect(++segments).toBeLessThan(10);
    }
    expect(segments).toBe(3); // tool step | final answer + notice | answer after the notice
    expect(lastEvent(r.events)).toMatchObject({ type: "done", status: "completed" });
    expect(noticeEvents(all)).toHaveLength(1);
    expect(h.llmBodies).toHaveLength(3);
    expect(lastMsg(h.llmBodies[2]).content).toContain(NOTICE_HEAD);
    expect(((await runRow(runId)).checkpoint as Checkpoint).fileSync?.nudged).toBe(true);
    expect((await stepKinds(runId)).filter((k) => k === "notice")).toHaveLength(1);
  });

  it("plan mode never triggers it", async () => {
    h.script = [callsReply([{ id: "w1", name: W, args: {} }]), textReply("done")];
    const r = await h.chat({ content: "go", projectId: pid, permissionMode: "plan" });
    expect(noticeEvents(r.events)).toHaveLength(0);
    expect(h.llmBodies).toHaveLength(2);
  });
});

describe("file-sync effects", () => {
  const ext: Tool = { name: "ext", description: "x", risk: "write", parameters: {}, fileSync: () => "external", async execute() { return 1; } };
  const client: Tool = { name: "client", description: "x", risk: "write", parameters: {}, clientSide: () => true, async execute() { return 1; } };
  const plain: Tool = { name: "plain", description: "x", risk: "read", parameters: {}, async execute() { return 1; } };
  const reg = new ToolRegistry().register(ext, client, plain, fileWriteTool);
  const batch = (calls: [string, boolean?][]): PendingTools => ({
    calls: calls.map(([name], i) => ({ type: "tool_call", id: `c${i}`, name, args: {} })),
    results: Object.fromEntries(calls.map(([, err], i) => [`c${i}`, { result: "ok", ...(err ? { isError: true } : {}) }])),
  });

  it("tracks external changes since the last project write; errors and read tools never count", () => {
    expect(trackFileSync(undefined, batch([["plain"]]), reg)).toBeUndefined();
    expect(trackFileSync(undefined, batch([["ext", true]]), reg)).toBeUndefined();
    let s = trackFileSync(undefined, batch([["ext"]]), reg);
    expect(s?.external).toEqual(["ext"]);
    s = trackFileSync(s, batch([["client"]]), reg); // client-side tools without fileSync count as external
    expect(s?.external).toEqual(["ext", "client"]);
    s = trackFileSync(s, batch([["file_write"]]), reg);
    expect(s?.external).toBeUndefined();
    expect(trackFileSync({ nudged: true }, batch([["ext"]]), reg)).toEqual({ nudged: true, external: ["ext"] });
  });

  it("built-in tools declare what they do", () => {
    for (const t of [fileWriteTool, fileEditTool, fileDeleteTool]) expect(t.fileSync?.({}, {})).toBe("project");
    expect(httpRequestTool.fileSync?.({ url: "https://x" }, {})).toBeNull();
    expect(httpRequestTool.fileSync?.({ method: "head" }, {})).toBeNull();
    expect(httpRequestTool.fileSync?.({ method: "POST" }, {})).toBe("external");
    expect(httpRequestTool.fileSync?.({ method: "put" }, {})).toBe("external");
    expect(httpRequestTool.fileSync?.({ method: "POST", saveResponseTo: "out.bin" }, {})).toBe("project");
    // code_run saves the files it writes into the project itself; only files it couldn't save are left outside
    expect(codeRunTool.fileSync?.({}, { ok: true, stdout: "1" })).toBeNull();
    expect(codeRunTool.fileSync?.({}, { savedFiles: [{ path: "a" }] })).toBe("project");
    expect(codeRunTool.fileSync?.({ language: "python" }, { files: [{ path: "a" }] })).toBe("project");
    expect(codeRunTool.fileSync?.({}, { savedFiles: [{ path: "a" }], notSaved: [{ path: "b", reason: "big" }] })).toBe("external");
    expect(mcpReadOnly({ annotations: { readOnlyHint: true }, riskLevel: "read" })).toBe(true);
    expect(mcpReadOnly({ annotations: null, riskLevel: "read" })).toBe(true); // the user marked it read
    expect(mcpReadOnly({ annotations: null, riskLevel: "external" })).toBe(false);
    expect(mcpReadOnly({ annotations: { readOnlyHint: false }, riskLevel: "write" })).toBe(false);
  });
});
