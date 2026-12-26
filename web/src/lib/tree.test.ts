import { describe, expect, it } from "vitest";
import type { StoredMessageDTO } from "@edgemind/shared";
import { isRunNotice, toTurns } from "./tree";

const msg = (id: string, role: StoredMessageDTO["role"], parts: StoredMessageDTO["parts"]): StoredMessageDTO => ({
  id, parentId: null, role, parts, runId: "r", createdAt: "2026-12-25T00:00:00.000Z",
});

describe("run notices in turns", () => {
  it("a file-sync notice stays in its turn's replies; other system rows are dropped", () => {
    const notice = msg("n", "system", [{ type: "text", text: "[System notice: file sync check.]", notice: "file_sync" }]);
    const plain = msg("s", "system", [{ type: "text", text: "summary" }]);
    expect(isRunNotice(notice)).toBe(true);
    expect(isRunNotice(plain)).toBe(false);
    const turns = toTurns([
      msg("u", "user", [{ type: "text", text: "go" }]),
      msg("a1", "assistant", [{ type: "text", text: "done" }]),
      notice,
      plain,
      msg("a2", "assistant", [{ type: "text", text: "synced" }]),
    ]);
    expect(turns).toHaveLength(1);
    expect(turns[0].replies.map((m) => m.id)).toEqual(["a1", "n", "a2"]);
  });
});
