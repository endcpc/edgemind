/**
 * Step / token / cost caps: the effective step limit in 全部權限 mode, and 繼續執行 after a run stopped at a cap
 * (fresh allowance from a recorded baseline, refused once a newer turn exists, both stream and background mode).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { builtinRegistry, type Tool } from "../src/agent/tools";
import { runs } from "../src/db/schema";
import type { Checkpoint } from "../src/agent/store";
import { Harness, callsReply, convOf, lastEvent, runIdOf, textReply } from "./harness";

const probe: Tool = {
  name: "probe", description: "read probe", risk: "read",
  parameters: { type: "object", properties: {} },
  async execute() { return "ok"; },
};
const h = new Harness({ tools: builtinRegistry().register(probe) });
const call = (id: string, tokens?: [number, number]) => callsReply([{ id, name: "probe", args: {} }], tokens);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(() => h.setup());
afterAll(() => h.teardown());
beforeEach(async () => {
  h.script = [];
  h.llmBodies = [];
  await h.t.database.query(`DELETE FROM settings WHERE key IN ('permission_mode','full_mode_caps','model_prices','max_steps')`);
});

async function runRow(id: string) {
  const [r] = await h.t.database.db.select().from(runs).where(eq(runs.id, id));
  return r;
}

async function waitFinished(id: string, ms = 10_000) {
  const t0 = Date.now();
  for (;;) {
    const r = await runRow(id);
    if (["completed", "failed", "stopped"].includes(r.status)) return r;
    if (Date.now() - t0 > ms) throw new Error(`run ${id} still ${r.status}`);
    await sleep(30);
  }
}

describe("effective step limit", () => {
  it("full mode uses the full-mode step cap instead of max_steps; without it, max_steps; other modes keep max_steps", async () => {
    const c = h.client();
    await c.req("PUT", "/settings/agent", { maxSteps: 2, fullModeCaps: { maxSteps: 4, maxTokens: null, maxCostUsd: null } });
    await c.req("PUT", "/permissions/mode", { scope: "global", mode: "full" });

    // full mode, cap set: runs past max_steps (2) up to the full-mode cap (4)
    h.script = [call("a"), call("b"), call("c"), call("d"), textReply("never")];
    let r = await h.chat({ content: "loop" });
    expect(lastEvent(r.events)).toEqual({ type: "done", status: "completed", reason: "full_mode_step_cap", limit: 4 });
    expect(h.llmBodies.length).toBe(4);
    expect((await runRow(runIdOf(r.events))).stepCount).toBe(4);

    // full mode, no step cap: max_steps applies, with its own finish reason
    h.llmBodies = [];
    await c.req("PUT", "/settings/agent", { fullModeCaps: { maxSteps: null, maxTokens: null, maxCostUsd: null } });
    h.script = [call("a"), call("b"), textReply("never")];
    r = await h.chat({ content: "loop" });
    expect(lastEvent(r.events)).toEqual({ type: "done", status: "completed", reason: "max_steps", limit: 2 });
    expect(h.llmBodies.length).toBe(2);

    // other modes: max_steps even when a (larger) full-mode cap is set
    h.llmBodies = [];
    await c.req("PUT", "/settings/agent", { fullModeCaps: { maxSteps: 4, maxTokens: null, maxCostUsd: null } });
    await c.req("PUT", "/permissions/mode", { scope: "global", mode: "auto_edit" });
    h.script = [call("a"), call("b"), textReply("never")];
    r = await h.chat({ content: "loop" });
    expect(lastEvent(r.events)).toEqual({ type: "done", status: "completed", reason: "max_steps", limit: 2 });
    expect(h.llmBodies.length).toBe(2);
  });
});

describe("繼續執行 after a cap", () => {
  it("stream: the run status says it can continue; continue records a baseline and grants a fresh step allowance", async () => {
    const c = h.client();
    h.script = [call("a"), call("b")];
    let r = await h.chat({ content: "loop", maxSteps: 2 });
    const runId = runIdOf(r.events);
    expect(lastEvent(r.events)).toEqual({ type: "done", status: "completed", reason: "max_steps", limit: 2 });
    const st = (await c.get(`/runs/${runId}`)).body;
    expect(st).toMatchObject({ status: "completed", finishReason: "max_steps", capLimit: 2, continuable: true });
    // after a reload the conversation says how its latest turn ended
    const conv = (await c.get(`/conversations/${convOf(r.events)}/messages`)).body;
    expect(conv.activeRun).toBeNull();
    expect(conv.latestRun).toMatchObject({ id: runId, status: "completed", finishReason: "max_steps", capLimit: 2, continuable: true });

    // continue: two more steps (a fresh allowance of 2), then the cap again
    h.script = [call("c"), call("d"), textReply("never")];
    r = await h.chat({ runId, action: "continue" });
    expect(lastEvent(r.events)).toEqual({ type: "done", status: "completed", reason: "max_steps", limit: 2 });
    expect(h.llmBodies.length).toBe(4);
    let row = await runRow(runId);
    expect(row.stepCount).toBe(4);
    expect((row.checkpoint as Checkpoint).capBase).toMatchObject({ steps: 2 });
    // the continued model step saw the whole chain (tool results of the first segment included)
    expect(h.llmBodies[2].messages.filter((m: any) => m.role === "tool").length).toBe(2);

    // continue again: the model finishes on its own
    h.script = [textReply("done now")];
    r = await h.chat({ runId, action: "continue" });
    expect(lastEvent(r.events)).toEqual({ type: "done", status: "completed", reason: "stop" });
    row = await runRow(runId);
    expect(row.finishedAt).not.toBeNull();
    expect((row.checkpoint as Checkpoint).capBase).toMatchObject({ steps: 4 });
    expect((await c.get(`/runs/${runId}`)).body).toMatchObject({ finishReason: "stop", continuable: false });

    // a run that finished normally is not reopened by continue (it replays its terminal event)
    r = await h.chat({ runId, action: "continue" });
    expect(lastEvent(r.events)).toMatchObject({ type: "done", status: "completed", reason: "stop" });
    expect(h.llmBodies.length).toBe(5);
  });

  it("token cap: continuing counts tokens from the baseline", async () => {
    const c = h.client();
    await c.req("PUT", "/permissions/mode", { scope: "global", mode: "full" });
    await c.req("PUT", "/settings/agent", { fullModeCaps: { maxSteps: null, maxTokens: 1000, maxCostUsd: null } });
    h.script = [call("a", [900, 200])];
    let r = await h.chat({ content: "loop" });
    const runId = runIdOf(r.events);
    expect(lastEvent(r.events)).toEqual({ type: "done", status: "completed", reason: "full_mode_token_cap", limit: 1000 });
    // 1100 tokens used; after continuing only what comes next counts (600 < 1000), so the run goes on to finish
    h.script = [call("b", [500, 100]), textReply("finished")];
    r = await h.chat({ runId, action: "continue" });
    expect(lastEvent(r.events)).toEqual({ type: "done", status: "completed", reason: "stop" });
    expect((((await runRow(runId)).checkpoint as Checkpoint).capBase)).toMatchObject({ tokens: 1100 }); // usage when continued
  });

  it("is refused with 409 once the conversation has a newer turn; concurrent continues run it once", async () => {
    h.script = [call("a")];
    const r1 = await h.chat({ content: "loop", maxSteps: 1 });
    const runId = runIdOf(r1.events);
    const conversationId = convOf(r1.events);

    // two continues at once: exactly one reopens it (the other is refused, finds it busy, or replays the finished run)
    h.llmBodies = [];
    h.script = [textReply("once")];
    const [a, b] = await Promise.all([h.chat({ runId, action: "continue" }), h.chat({ runId, action: "continue" })]);
    expect(h.llmBodies.length).toBe(1);
    expect((await waitFinished(runId)).status).toBe("completed");
    for (const x of [a, b]) {
      if (x.status === 409) expect(x.json.error).toBe("conflict");
      else if (lastEvent(x.events).type === "error") expect((lastEvent(x.events) as any).error.code).toBe("busy");
      else expect(lastEvent(x.events)).toMatchObject({ type: "done", status: "completed" });
    }

    // a new cap stop, then a newer turn: the old run can no longer be continued
    h.script = [call("b")];
    const r2 = await h.chat({ conversationId, content: "again", maxSteps: 1 });
    const run2 = runIdOf(r2.events);
    expect(lastEvent(r2.events)).toMatchObject({ reason: "max_steps" });
    h.script = [textReply("newer")];
    await h.chat({ conversationId, content: "newer turn" });
    expect((await h.client().get(`/runs/${run2}`)).body).toMatchObject({ finishReason: "max_steps", continuable: false });
    h.llmBodies = [];
    const refused = await h.chat({ runId: run2, action: "continue" });
    expect(refused.status).toBe(409);
    expect(refused.json.error).toBe("not_latest");
    expect(h.llmBodies.length).toBe(0);
    expect((await runRow(run2)).status).toBe("completed");
  });

  it("background: a cap stop can be continued (202) and runs on in the background", async () => {
    const c = h.client();
    h.script = [call("a")];
    const r1 = await h.chat({ content: "loop", maxSteps: 1, mode: "background" });
    expect(r1.status).toBe(202);
    const runId = r1.json.runId as string;
    let row = await waitFinished(runId);
    expect((row.checkpoint as Checkpoint).finishReason).toBe("max_steps");
    expect((await c.get(`/runs/${runId}/events?after=0`)).body).toMatchObject({ status: "completed", finishReason: "max_steps", capLimit: 1 });

    h.script = [textReply("background done")];
    const r2 = await h.chat({ runId, action: "continue" });
    expect(r2.status).toBe(202);
    row = await waitFinished(runId);
    expect(row.status).toBe("completed");
    expect((row.checkpoint as Checkpoint).finishReason).toBe("stop");
    expect((row.checkpoint as Checkpoint).capBase).toMatchObject({ steps: 1 });
  });
});

describe("watching a run", () => {
  it("the step-log tap closes a stop whose segment died instead of waiting forever", async () => {
    h.script = [textReply("x")];
    const r = await h.chat({ content: "hi" });
    const runId = runIdOf(r.events);
    await h.t.database.query(`UPDATE runs SET status = 'stopping', finished_at = NULL, updated_at = now() - interval '5 minutes' WHERE id = $1`, [runId]);
    const app = h.app();
    const res = await app.request(`http://localhost/api/runs/${runId}/stream?after=0`, { headers: { cookie: [...h.cookies].map(([k, v]) => `${k}=${v}`).join("; ") } }, h.env);
    const { parseSse } = await import("../src/llm");
    const evs: any[] = [];
    for await (const e of parseSse(res.body!)) evs.push(JSON.parse(e.data));
    expect(evs[evs.length - 1]).toMatchObject({ type: "done", status: "stopped" });
    expect((await runRow(runId)).status).toBe("stopped");
  });
});
