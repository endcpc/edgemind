/**
 * The model's to-do list (the `todo` tool): parsing tool results and the `todos` field of GET /conversations/:id/messages
 * into items for the To-do panel and the compact todo tool cards. Accepts lists of every version (0.2.0 lists have no
 * id / verification).
 */
import type { TodoItemDTO } from "@edgemind/shared";

export type TodoItem = TodoItemDTO;

const STATUSES = ["pending", "in_progress", "done"] as const;

/** A stored / returned list as items; null when `v` isn't a list. Malformed entries are dropped. */
export function parseTodos(v: unknown): TodoItem[] | null {
  if (!Array.isArray(v)) return null;
  const out: TodoItem[] = [];
  for (const raw of v) {
    if (!raw || typeof raw !== "object") continue;
    const i = raw as Record<string, unknown>;
    if (typeof i.content !== "string" || !i.content) continue;
    const status = (STATUSES as readonly string[]).includes(i.status as string) ? (i.status as TodoItem["status"]) : "pending";
    const item: TodoItem = { content: i.content, status };
    if (typeof i.id === "string" && i.id) item.id = i.id;
    if (typeof i.verification === "string" && i.verification) item.verification = i.verification;
    out.push(item);
  }
  return out;
}

/** Whether a todo call writes the list (full list or the compact update form) rather than reading it. */
export const todoWrites = (args: unknown): boolean => {
  const a = (args ?? {}) as Record<string, unknown>;
  return Array.isArray(a.items) || Array.isArray(a.update);
};

/** The list a todo tool result carries (`{ items }`, also after a plan review), or null (error / unknown shape). */
export function todosFromResult(result: unknown, isError?: boolean): TodoItem[] | null {
  if (isError || !result || typeof result !== "object") return null;
  return parseTodos((result as { items?: unknown }).items);
}

export function todoProgress(items: TodoItem[]): { done: number; total: number } {
  return { done: items.filter((i) => i.status === "done").length, total: items.length };
}

export const allDone = (items: TodoItem[]) => items.length > 0 && items.every((i) => i.status === "done");

/** What a todo tool card shows: a write ("Updated the to-do list 1/3"), a read, a failure, or still running. */
export type TodoCallView =
  | { kind: "write"; done: number; total: number; items: TodoItem[]; approved?: boolean; changes?: string }
  | { kind: "read"; done: number; total: number; items: TodoItem[] }
  | { kind: "error"; message: string }
  | { kind: "pending" };

export function todoCallView(args: unknown, result: unknown, isError?: boolean): TodoCallView {
  if (result === undefined) return { kind: "pending" };
  if (isError) return { kind: "error", message: typeof result === "string" ? result : JSON.stringify(result) };
  const items = todosFromResult(result) ?? [];
  const { done, total } = todoProgress(items);
  if (!todoWrites(args)) return { kind: "read", done, total, items };
  const r = result as { approved?: unknown; changesRequested?: unknown };
  return {
    kind: "write", done, total, items,
    ...(typeof r.approved === "boolean" ? { approved: r.approved } : {}),
    ...(typeof r.changesRequested === "string" && r.changesRequested ? { changes: r.changesRequested } : {}),
  };
}

/**
 * The newest list along the shown messages (oldest → newest) plus live results not stored yet: the last successful
 * todo result wins. `fallback` (the server's `todos`) is used when the path has none.
 */
export function latestTodos(
  messages: { parts: { type: string; [k: string]: unknown }[] }[],
  live: Record<string, { result: unknown; isError?: boolean }> = {},
  liveCalls: { id: string; name: string }[] = [],
  fallback: TodoItem[] | null = null,
): TodoItem[] | null {
  const todoCalls = new Set<string>();
  let latest: TodoItem[] | null = null;
  for (const m of messages) {
    for (const p of m.parts) {
      if (p.type === "tool_call" && p.name === "todo") todoCalls.add(p.id as string);
      else if (p.type === "tool_result" && todoCalls.has(p.callId as string)) {
        const items = todosFromResult(p.result, p.isError as boolean | undefined);
        if (items) latest = items;
      }
    }
  }
  for (const c of liveCalls) if (c.name === "todo") todoCalls.add(c.id);
  for (const [id, r] of Object.entries(live)) {
    if (!todoCalls.has(id)) continue;
    const items = todosFromResult(r.result, r.isError);
    if (items) latest = items;
  }
  return latest ?? fallback;
}
