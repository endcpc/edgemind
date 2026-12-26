/**
 * Active skills: a SKILL.md loaded with skill_load (or a skill set to always load) is injected into the system prompt
 * ("# Active Skills") on every later step of the conversation — across runs and compaction — while it stays enabled and
 * allowed in the project, within ACTIVE_SKILLS_MAX_CHARS. Also: namespaced names from other agents ("plugin:name"),
 * the compatibility notes in the skills section, and sub-agents not activating skills in the parent conversation.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { conversations } from "../src/db/schema";
import { ACTIVE_SKILLS_MAX_CHARS } from "../src/tools/skills";
import { Harness, callsReply, convOf, textReply } from "./harness";
import { S3Mock } from "./s3-mock";

const s3 = new S3Mock();
const h = new Harness({ deps: { s3Fetch: s3.fetch } });

const md = (name: string, description: string, body: string) => `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}`;
const sysOf = (body: any) => body.messages[0].content as string;
const lastTool = (body: any) => {
  const m = [...body.messages].reverse().find((x: any) => x.role === "tool");
  return JSON.parse(m.content);
};
const activeOf = async (conv: string) => (await h.t.database.db.select().from(conversations).where(eq(conversations.id, conv)))[0].activeSkills;

beforeAll(async () => {
  await h.setup();
  await h.client().req("PUT", "/permissions/mode", { scope: "global", mode: "auto_edit" });
});
afterAll(() => h.teardown());
beforeEach(async () => {
  h.script = [];
  h.llmBodies = [];
  const c = h.client();
  for (const s of (await c.get("/skills")).body) if (!["e2b-sandbox", "self-hosted-runner", "vercel-sandbox"].includes(s.name)) await c.req("DELETE", `/skills/${s.id}`);
});

describe("active skills", () => {
  it("a loaded SKILL.md is in the system prompt from the next step on, in later runs too; reloading returns a short result", async () => {
    const c = h.client();
    const sk = (await c.post("/skills", { content: md("brainstorming", "Use before any creative work", "# Brainstorming\nMARKER-BRAIN: ask one question at a time, then present the design and wait for approval.\n") })).body;
    expect(sk.alwaysLoad).toBe(false);
    h.script = [callsReply([{ id: "l1", name: "skill_load", args: { name: "brainstorming" } }]), textReply("What are we building?")];
    const r1 = await h.chat({ content: "build me a todo app", permissionMode: "full" });
    const conv = convOf(r1.events);
    expect(sysOf(h.llmBodies[0])).not.toContain("# Active Skills");
    // first load: full instructions in the tool result, and the skill is marked active
    const first = lastTool(h.llmBodies[1]);
    expect(first).toMatchObject({ name: "brainstorming", active: true });
    expect(first.instructions).toContain("MARKER-BRAIN");
    expect(first.note).toContain("Active Skills");
    // the very next model step: binding section with the body; English, and it says the permission mode never skips steps
    const sys1 = sysOf(h.llmBodies[1]);
    expect(sys1).toContain("# Active Skills\nThe Skills below are active in this conversation");
    expect(sys1).toContain("## Skill: brainstorming\n# Brainstorming\nMARKER-BRAIN");
    expect(sys1).toContain("never lets you skip a Skill's steps");
    expect(sys1).not.toContain("description: Use before");
    expect(sys1.indexOf("# Available Skills")).toBeLessThan(sys1.indexOf("# Active Skills"));
    expect((await activeOf(conv))?.map((x) => x.name)).toEqual(["brainstorming"]);

    // a new run in the same conversation: active from its first request; loading again is short
    h.llmBodies = [];
    h.script = [callsReply([{ id: "l2", name: "skill_load", args: { name: "brainstorming" } }]), textReply("ok")];
    await h.chat({ conversationId: conv, content: "a web app" });
    expect(sysOf(h.llmBodies[0])).toContain("MARKER-BRAIN");
    const again = lastTool(h.llmBodies[1]);
    expect(again).toMatchObject({ name: "brainstorming", active: true });
    expect(again.instructions).toBeUndefined();
    expect(again.note).toMatch(/already active/);
    expect(sysOf(h.llmBodies[1]).match(/MARKER-BRAIN/g)).toHaveLength(1);

    // a different conversation is not affected
    h.llmBodies = [];
    h.script = [textReply("hi")];
    await h.chat({ content: "hello" });
    expect(sysOf(h.llmBodies[0])).not.toContain("# Active Skills");
  });

  it("survives compaction: the skill_load result is summarized away, the skill stays in the system prompt", async () => {
    const c = h.client();
    await c.post("/skills", { content: md("writing-plans", "Write a plan before coding", "MARKER-PLAN: write the plan with todo and wait for approval.\n") });
    h.script = [callsReply([{ id: "w1", name: "skill_load", args: { name: "writing-plans" } }]), textReply("A1")];
    const conv = convOf((await h.chat({ content: "plan it" })).events);
    h.script = [textReply("A2")];
    await h.chat({ conversationId: conv, content: "second" });
    h.script = [textReply("- summary of the earlier turns")];
    expect((await c.post(`/conversations/${conv}/compact`)).body).toMatchObject({ compacted: true });
    h.llmBodies = [];
    h.script = [textReply("A3")];
    await h.chat({ conversationId: conv, content: "third" });
    const body = h.llmBodies[0];
    expect(sysOf(body)).toContain("summary of the earlier turns");
    expect(JSON.stringify(body.messages.slice(1))).not.toContain("MARKER-PLAN"); // the tool result is gone…
    expect(sysOf(body)).toContain("## Skill: writing-plans\nMARKER-PLAN"); // …the active skill is not
  });

  it("a disabled, deleted or project-disallowed skill is not injected", async () => {
    const c = h.client();
    const a = (await c.post("/skills", { content: md("exec-plans", "Execute a plan", "MARKER-EXEC\n") })).body;
    const pid = (await c.post("/projects", { name: "P" })).body.id;
    h.script = [callsReply([{ id: "e1", name: "skill_load", args: { name: "exec-plans" } }]), textReply("ok")];
    const conv = convOf((await h.chat({ content: "go", projectId: pid })).events);
    expect(sysOf(h.llmBodies[1])).toContain("MARKER-EXEC");

    const turn = async () => {
      h.llmBodies = [];
      h.script = [textReply("ok")];
      await h.chat({ conversationId: conv, content: "next" });
      return sysOf(h.llmBodies[0]);
    };
    await c.req("PATCH", `/projects/${pid}`, { enabledSkills: [] });
    expect(await turn()).not.toContain("MARKER-EXEC");
    await c.req("PATCH", `/projects/${pid}`, { enabledSkills: null });
    expect(await turn()).toContain("MARKER-EXEC"); // still on the conversation's list
    await c.req("PATCH", `/skills/${a.id}`, { enabled: false });
    expect(await turn()).not.toContain("MARKER-EXEC");
    await c.req("PATCH", `/skills/${a.id}`, { enabled: true });
    expect(await turn()).toContain("MARKER-EXEC");
    await c.req("DELETE", `/skills/${a.id}`);
    expect(await turn()).not.toContain("# Active Skills");
  });

  it(`caps the injected text at ${ACTIVE_SKILLS_MAX_CHARS} characters: newest wins, the rest is named`, async () => {
    const c = h.client();
    const big = (tag: string) => `${tag}\n${"x".repeat(Math.floor(ACTIVE_SKILLS_MAX_CHARS * 0.6))}\n`;
    await c.post("/skills", { content: md("big-one", "First big skill", big("MARKER-ONE")) });
    await c.post("/skills", { content: md("big-two", "Second big skill", big("MARKER-TWO")) });
    h.script = [
      callsReply([{ id: "b1", name: "skill_load", args: { name: "big-one" } }]),
      callsReply([{ id: "b2", name: "skill_load", args: { name: "big-two" } }]),
      textReply("ok"),
    ];
    const conv = convOf((await h.chat({ content: "both" })).events);
    expect(sysOf(h.llmBodies[1])).toContain("MARKER-ONE");
    const sys = sysOf(h.llmBodies[2]);
    expect(sys).toContain("MARKER-TWO");
    expect(sys).not.toContain("MARKER-ONE");
    expect(sys).toContain(`(Left out because active Skills are limited to ${ACTIVE_SKILLS_MAX_CHARS} characters: big-one.`);
    // loading the dropped one again makes it the newest: full result (it was not in the prompt), then it is in
    h.llmBodies = [];
    h.script = [callsReply([{ id: "b3", name: "skill_load", args: { name: "big-one" } }]), textReply("ok")];
    await h.chat({ conversationId: conv, content: "one again" });
    expect(lastTool(h.llmBodies[1]).note).toMatch(/already active/); // now included (newest), so short
    const sys2 = sysOf(h.llmBodies[1]);
    expect(sys2).toContain("MARKER-ONE");
    expect(sys2).not.toContain("MARKER-TWO");
    expect(sys2).toContain("characters: big-two.");
    // one skill larger than the cap on its own is truncated, with a note
    await c.post("/skills", { content: md("huge", "Huge", `MARKER-HUGE\n${"y".repeat(ACTIVE_SKILLS_MAX_CHARS + 500)}\n`) });
    h.llmBodies = [];
    h.script = [callsReply([{ id: "h1", name: "skill_load", args: { name: "huge" } }]), textReply("ok")];
    await h.chat({ content: "huge" });
    const loaded = lastTool(h.llmBodies[1]);
    expect(loaded.instructions).toContain("MARKER-HUGE"); // truncated in the prompt → the tool result keeps the text
    const sys3 = sysOf(h.llmBodies[1]);
    expect(sys3).toContain("MARKER-HUGE");
    expect(sys3).toContain("(Truncated because active Skills are limited to");
    expect(sys3.length).toBeLessThan(ACTIVE_SKILLS_MAX_CHARS + 10_000);
  });

  it("always load: active in every conversation from the first turn, settable over the API, respects project restrictions", async () => {
    const c = h.client();
    const s = (await c.post("/skills", { content: md("using-superpowers", "Use when starting any conversation", "MARKER-USING: check skills before any response.\n") })).body;
    expect((await c.req("PATCH", `/skills/${s.id}`, { alwaysLoad: "yes" })).status).toBe(400);
    expect((await c.req("PATCH", `/skills/${s.id}`, {})).status).toBe(400);
    const on = await c.req("PATCH", `/skills/${s.id}`, { alwaysLoad: true });
    expect(on.body).toMatchObject({ alwaysLoad: true, enabled: true });
    expect((await c.get("/skills")).body.find((x: any) => x.id === s.id).alwaysLoad).toBe(true);
    expect((await c.get(`/skills/${s.id}`)).body.alwaysLoad).toBe(true);

    h.script = [callsReply([{ id: "u1", name: "skill_load", args: { name: "using-superpowers" } }]), textReply("hi")];
    await h.chat({ content: "hello" });
    expect(sysOf(h.llmBodies[0])).toContain("## Skill: using-superpowers\nMARKER-USING");
    expect(lastTool(h.llmBodies[1]).instructions).toBeUndefined(); // already active → short

    const pid = (await c.post("/projects", { name: "Q" })).body.id;
    await c.req("PATCH", `/projects/${pid}`, { enabledSkills: [] });
    h.llmBodies = [];
    h.script = [textReply("hi")];
    await h.chat({ content: "hello", projectId: pid });
    expect(sysOf(h.llmBodies[0])).not.toContain("MARKER-USING");

    // enabling only toggles enabled; alwaysLoad stays
    expect((await c.req("PATCH", `/skills/${s.id}`, { enabled: false })).body).toMatchObject({ enabled: false, alwaysLoad: true });
    h.llmBodies = [];
    h.script = [textReply("hi")];
    await h.chat({ content: "hello" });
    expect(sysOf(h.llmBodies[0])).not.toContain("MARKER-USING");
    await c.req("PATCH", `/skills/${s.id}`, { enabled: true, alwaysLoad: false });
    h.llmBodies = [];
    h.script = [textReply("hi")];
    await h.chat({ content: "hello" });
    expect(sysOf(h.llmBodies[0])).not.toContain("# Active Skills");
  });

  it("namespaced names from other agents load the skill; the skills section maps other agents' tools", async () => {
    const c = h.client();
    await c.post("/skills", { content: md("brainstorming", "Use before any creative work", "MARKER-NS\n") });
    h.script = [
      callsReply([{ id: "n1", name: "skill_load", args: { name: "superpowers:brainstorming" } }, { id: "n2", name: "skill_load", args: { name: "superpowers:nope" } }]),
      textReply("ok"),
    ];
    await h.chat({ content: "brainstorm" });
    const sys0 = sysOf(h.llmBodies[0]);
    expect(sys0).toContain("“superpowers:x” → skill_load with name x");
    expect(sys0).toContain("TodoWrite or any todo / checklist tool → todo");
    expect(sys0).toContain("→ ask_user");
    expect(sys0).toContain("→ subagent (or agent_delegate");
    const msgs = h.llmBodies[1].messages.filter((m: any) => m.role === "tool").map((m: any) => m.content);
    expect(JSON.parse(msgs[0])).toMatchObject({ name: "brainstorming", active: true });
    expect(msgs[1]).toMatch(/superpowers:nope/);
    expect(sysOf(h.llmBodies[1])).toContain("MARKER-NS");
  });

  it("a sub-agent's skill_load reads the skill without activating it in the conversation", async () => {
    const c = h.client();
    await c.post("/skills", { content: md("research-notes", "How to take research notes", "MARKER-SUB\n") });
    h.script = [
      callsReply([{ id: "s1", name: "subagent", args: { task: "read the research-notes skill" } }]),
      callsReply([{ id: "x1", name: "skill_load", args: { name: "research-notes" } }]), // sub-agent step 1
      textReply("notes read"), // sub-agent step 2
      textReply("done"),
    ];
    const conv = convOf((await h.chat({ content: "delegate", permissionMode: "full" })).events);
    expect(JSON.stringify(h.llmBodies[2].messages)).toContain("MARKER-SUB"); // the sub-agent got the text
    expect(sysOf(h.llmBodies[3])).not.toContain("# Active Skills");
    expect(await activeOf(conv)).toBeNull();
  });
});
