/** todo (the model's own task list, stored on the conversation) and ask_user (pauses the run for an answer). */
import { eq } from "drizzle-orm";
import { conversations } from "../db/schema";
import type { Tool } from "../agent/tools";
import { LocalizedError, lmsg, pz } from "../i18n";

const STATUSES = ["pending", "in_progress", "done"] as const;
export type TodoStatus = (typeof STATUSES)[number];
export interface TodoItem {
  id?: string;
  content: string;
  status: TodoStatus;
  /** How a done item was checked (required to mark an item done). */
  verification?: string;
}

const MAX_ITEMS = 100;

/** A stored list (any version: 0.2.0 lists have no id / verification) as items; malformed entries are dropped. */
export function readTodos(v: unknown): TodoItem[] {
  if (!Array.isArray(v)) return [];
  const out: TodoItem[] = [];
  for (const i of v) {
    if (!i || typeof i !== "object") continue;
    const content = typeof (i as any).content === "string" ? (i as any).content : "";
    if (!content) continue;
    const status = STATUSES.includes((i as any).status) ? ((i as any).status as TodoStatus) : "pending";
    const item: TodoItem = { content, status };
    if (typeof (i as any).id === "string" && (i as any).id) item.id = (i as any).id;
    if (typeof (i as any).verification === "string" && (i as any).verification) item.verification = (i as any).verification;
    out.push(item);
  }
  return out;
}

/** Items not done yet. */
export const openTodos = (items: TodoItem[]) => items.filter((i) => i.status !== "done");

const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/** Model-facing tool errors are English in every locale. */
class TodoError extends Error {}

function validate(items: TodoItem[]): void {
  if (items.length > MAX_ITEMS) throw new TodoError(`The list can have at most ${MAX_ITEMS} items.`);
  const active = items.filter((i) => i.status === "in_progress");
  if (active.length > 1) throw new TodoError(`At most one item can be in_progress at a time (got ${active.length}). Keep one in_progress and set the others to pending or done.`);
  const unverified = items.findIndex((i) => i.status === "done" && !i.verification);
  if (unverified >= 0) throw new TodoError(`Item ${unverified + 1} ("${items[unverified].content.slice(0, 80)}") is marked done without a verification. Say how you checked it in "verification" (for example the command you ran and its result, or the file you read back), or keep it in_progress.`);
  const ids = items.flatMap((i) => (i.id ? [i.id] : []));
  if (new Set(ids).size !== ids.length) throw new TodoError("Item ids must be unique.");
}

export const todoTool: Tool = {
  name: "todo",
  description: pz("prompt.tools.misc.manageYourOwnTaskList"),
  risk: "read",
  parameters: {
    type: "object",
    properties: {
      items: {
        type: "array",
        description: pz("prompt.tools.misc.todoItems"),
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: pz("prompt.tools.misc.todoItemId") },
            content: { type: "string" },
            status: { type: "string", enum: [...STATUSES] },
            verification: { type: "string", description: pz("prompt.tools.misc.todoVerification") },
          },
          required: ["content", "status"],
        },
      },
      update: {
        type: "array",
        description: pz("prompt.tools.misc.todoUpdate"),
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            index: { type: "integer", minimum: 1, description: pz("prompt.tools.misc.todoIndex") },
            status: { type: "string", enum: [...STATUSES] },
            verification: { type: "string" },
            content: { type: "string" },
          },
        },
      },
    },
  },
  targets: () => ({}),
  async execute(args, ctx) {
    if (ctx.subagent) throw new TodoError("Sub-agents can't change the to-do list; report back to the main agent instead.");
    const db = ctx.database.db;
    const current = async () => {
      const [c] = await db.select({ t: conversations.todos }).from(conversations).where(eq(conversations.id, ctx.conversationId)).limit(1);
      return readTodos(c?.t);
    };
    let items: TodoItem[];
    if (Array.isArray(args?.items)) {
      if (args.items.length > MAX_ITEMS) throw new TodoError(`The list can have at most ${MAX_ITEMS} items.`);
      items = args.items.map((i: any, n: number) => {
        const content = str(i?.content, 500);
        if (!content) throw new TodoError(`Item ${n + 1} needs content.`);
        const item: TodoItem = { content, status: STATUSES.includes(i?.status) ? i.status : "pending" };
        const id = str(i?.id, 64);
        if (id) item.id = id;
        const verification = str(i?.verification, 1000);
        if (verification) item.verification = verification;
        return item;
      });
    } else if (Array.isArray(args?.update)) {
      items = await current();
      if (!items.length) throw new TodoError("There is no to-do list to update yet. Write the whole list with items first.");
      for (const u of args.update as any[]) {
        const id = str(u?.id, 64);
        const idx = id ? items.findIndex((i) => i.id === id) : Number.isInteger(u?.index) ? u.index - 1 : -1;
        if (idx < 0 || idx >= items.length) throw new TodoError(`No item ${id ? `with id "${id}"` : `at index ${u?.index ?? "?"}`} (the list has ${items.length} items; index is 1-based).`);
        const next = { ...items[idx] };
        if (u?.status !== undefined) {
          if (!STATUSES.includes(u.status)) throw new TodoError(`Unknown status "${String(u.status)}" (use pending, in_progress or done).`);
          next.status = u.status;
        }
        const verification = str(u?.verification, 1000);
        if (verification) next.verification = verification;
        const content = str(u?.content, 500);
        if (content) next.content = content;
        items[idx] = next;
      }
    } else {
      return { items: await current() };
    }
    validate(items);
    await db.update(conversations).set({ todos: items }).where(eq(conversations.id, ctx.conversationId));
    const done = items.filter((i) => i.status === "done").length;
    return { ok: true, items, progress: `${done}/${items.length}` };
  },
};

/** Whether a todo call writes the list (full list or update form) rather than reading it. */
export const todoWrites = (args: any): boolean => Array.isArray(args?.items) || Array.isArray(args?.update);

/** Executed by the agent loop itself: the run pauses (waiting_approval) until the user answers. */
export const askUserTool: Tool = {
  name: "ask_user",
  description: pz("prompt.tools.misc.askTheUserAQuestion"),
  risk: "read",
  interactive: true,
  parameters: {
    type: "object",
    properties: {
      question: { type: "string" },
      choices: { type: "array", items: { type: "string" }, maxItems: 10 },
    },
    required: ["question"],
  },
  targets: () => ({}),
  async execute() {
    throw new LocalizedError(lmsg("prompt.tools.misc.askUserIsHandledBy"));
  },
};
