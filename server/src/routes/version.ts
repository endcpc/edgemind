/**
 * Update source of the web UI's "is this deployment the latest?" check (owner, cookie-authenticated):
 *   GET /api/settings/update-source   → { repo, branch }   (never set ⇒ scupro/edgemind @ main)
 *   PUT /api/settings/update-source   { repo, branch }  → { repo, branch }   (repo "" ⇒ check disabled)
 *
 * Stored in the key/value `settings` table under `update_source` (a new row, no migration). The check itself runs in
 * the browser against the public GitHub API; the server only keeps this preference. The deployment's own version is
 * the public GET /api/version (app.ts).
 */
import type { Hono } from "hono";
import type { UpdateSourceDTO } from "../../../shared/src/index";
import type { HonoEnv } from "../context";
import { BadInput } from "../lib/errors";
import { getSetting, setSetting } from "../lib/settings";
import { lmsg } from "../i18n";

export const UPDATE_SOURCE_SETTING = "update_source";
export const DEFAULT_UPDATE_SOURCE: UpdateSourceDTO = { repo: "scupro/edgemind", branch: "main" };

const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const BRANCH = /^(?!\/|.*\/$|.*\.\.|.*\/\/|.*@\{)[A-Za-z0-9._\/-]{1,200}$/;

/** "owner/repo", "https://github.com/owner/repo(.git)(/…)", "github.com/owner/repo" → "owner/repo"; "" stays ""; else null. */
export function normalizeRepo(v: unknown): string | null {
  if (typeof v !== "string") return null;
  let s = v.trim();
  if (!s) return "";
  s = s.replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, "").replace(/^git@github\.com:/i, "");
  const [owner, repo] = s.split("/");
  if (!owner || !repo) return null;
  const r = `${owner}/${repo.replace(/\.git$/i, "")}`;
  return REPO.test(r) ? r : null;
}

export function normalizeBranch(v: unknown): string | null {
  if (v === undefined || v === null || (typeof v === "string" && !v.trim())) return DEFAULT_UPDATE_SOURCE.branch;
  if (typeof v !== "string") return null;
  const s = v.trim();
  return BRANCH.test(s) ? s : null;
}

export function readUpdateSource(v: unknown): UpdateSourceDTO {
  if (!v || typeof v !== "object") return { ...DEFAULT_UPDATE_SOURCE };
  const o = v as Record<string, unknown>;
  return { repo: normalizeRepo(o.repo) ?? DEFAULT_UPDATE_SOURCE.repo, branch: normalizeBranch(o.branch) ?? DEFAULT_UPDATE_SOURCE.branch };
}

export function mountUpdateSource(app: Hono<HonoEnv>) {
  app.get("/settings/update-source", async (c) => c.json(readUpdateSource(await getSetting(c.get("database"), UPDATE_SOURCE_SETTING))));

  app.put("/settings/update-source", async (c) => {
    const body = await c.req.json().catch(() => null);
    const repo = normalizeRepo(body?.repo ?? "");
    if (repo === null) throw new BadInput(lmsg("updateSource.repoInvalid"));
    const branch = normalizeBranch(body?.branch);
    if (branch === null) throw new BadInput(lmsg("updateSource.branchInvalid"));
    const value: UpdateSourceDTO = { repo, branch };
    await setSetting(c.get("database"), UPDATE_SOURCE_SETTING, value);
    return c.json(value);
  });
}
