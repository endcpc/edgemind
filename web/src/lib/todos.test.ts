import { describe, expect, it } from "vitest";
import { allDone, latestTodos, parseTodos, todoCallView, todoProgress, todosFromResult } from "./todos";

describe("todo parsing", () => {
  it("reads 0.2.0 lists (no id / verification) and 0.3.0 lists; drops malformed entries", () => {
    expect(parseTodos([{ content: "a", status: "done" }, { content: "b", status: "weird" }, null, { status: "done" }, "x"])).toEqual([
      { content: "a", status: "done" },
      { content: "b", status: "pending" },
    ]);
    expect(parseTodos([{ id: "t1", content: "a", status: "done", verification: "ran tests" }])).toEqual([{ id: "t1", content: "a", status: "done", verification: "ran tests" }]);
    expect(parseTodos(null)).toBeNull();
    expect(parseTodos({ items: [] })).toBeNull();
  });

  it("takes the list from a todo result, never from an error", () => {
    expect(todosFromResult({ ok: true, items: [{ content: "a", status: "in_progress" }], progress: "0/1" })).toEqual([{ content: "a", status: "in_progress" }]);
    expect(todosFromResult("Tool failed: At most one item can be in_progress", true)).toBeNull();
    expect(todosFromResult({ items: [{ content: "a", status: "pending" }] }, true)).toBeNull();
  });

  it("progress and all-done", () => {
    const items = parseTodos([{ content: "a", status: "done", verification: "v" }, { content: "b", status: "in_progress" }, { content: "c", status: "pending" }])!;
    expect(todoProgress(items)).toEqual({ done: 1, total: 3 });
    expect(allDone(items)).toBe(false);
    expect(allDone([])).toBe(false);
    expect(allDone([{ content: "a", status: "done" }])).toBe(true);
  });

  it("card view: write / read / error / pending / plan review outcome", () => {
    const res = { ok: true, items: [{ content: "a", status: "done", verification: "v" }, { content: "b", status: "pending" }, { content: "c", status: "pending" }] };
    expect(todoCallView({ items: [] }, res)).toMatchObject({ kind: "write", done: 1, total: 3 });
    expect(todoCallView({ update: [{ index: 1, status: "done" }] }, res)).toMatchObject({ kind: "write", done: 1, total: 3 });
    expect(todoCallView({}, res)).toMatchObject({ kind: "read", done: 1, total: 3 });
    expect(todoCallView({ items: [] }, "boom", true)).toEqual({ kind: "error", message: "boom" });
    expect(todoCallView({ items: [] }, undefined)).toEqual({ kind: "pending" });
    expect(todoCallView({ items: [] }, { ...res, approved: false, changesRequested: "add tests" })).toMatchObject({ kind: "write", approved: false, changes: "add tests" });
  });

  it("latest list along the path: stored results, then live ones; the server list as fallback", () => {
    const msgs = [
      { parts: [{ type: "tool_call", id: "c1", name: "todo", args: { items: [] } }] },
      { parts: [{ type: "tool_result", callId: "c1", name: "todo", result: { items: [{ content: "a", status: "in_progress" }] } }] },
      { parts: [{ type: "tool_call", id: "c2", name: "todo", args: { update: [] } }, { type: "tool_call", id: "w", name: "file_write", args: {} }] },
      { parts: [{ type: "tool_result", callId: "c2", name: "todo", result: "Tool failed", isError: true }, { type: "tool_result", callId: "w", name: "file_write", result: { items: [{ content: "not a todo", status: "done" }] } }] },
    ];
    expect(latestTodos(msgs)).toEqual([{ content: "a", status: "in_progress" }]);
    const live = { c3: { result: { items: [{ content: "a", status: "done", verification: "v" }] } } };
    expect(latestTodos([...msgs, { parts: [{ type: "tool_call", id: "c3", name: "todo", args: { update: [] } }] }], live)).toEqual([{ content: "a", status: "done", verification: "v" }]);
    expect(latestTodos([], {}, [], [{ content: "from server", status: "pending" }])).toEqual([{ content: "from server", status: "pending" }]);
    expect(latestTodos([])).toBeNull();
  });
});
