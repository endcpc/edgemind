/** Typed access to the key/value `settings` table (non-secret values). */
import { eq } from "drizzle-orm";
import type { AgentSettingsDTO, FullModeCaps, GuardSettings, TaskPlanning } from "../../../shared/src/index";
import { DEFAULT_GUARDS, DEFAULT_TASK_PLANNING, TASK_PLANNING_MODES } from "../../../shared/src/index";
import type { Database } from "../db/client";
import { settings } from "../db/schema";

export async function getSetting<T = unknown>(database: Database, key: string): Promise<T | undefined> {
  const [row] = await database.db.select({ value: settings.value }).from(settings).where(eq(settings.key, key)).limit(1);
  return (row?.value ?? undefined) as T | undefined;
}

export async function setSetting(database: Database, key: string, value: unknown): Promise<void> {
  await database.db
    .insert(settings)
    .values({ key, value: value as object })
    .onConflictDoUpdate({ target: settings.key, set: { value: value as object, updatedAt: new Date() } });
}

export const DEFAULT_MAX_STEPS = 25;
export const DEFAULT_FULL_CAPS: FullModeCaps = { maxSteps: 50, maxTokens: 2_000_000, maxCostUsd: null };

const posNum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);

export function normalizeCaps(v: any): FullModeCaps {
  if (!v || typeof v !== "object") return { ...DEFAULT_FULL_CAPS };
  return {
    maxSteps: posNum(v.maxSteps) !== null ? Math.floor(v.maxSteps) : null,
    maxTokens: posNum(v.maxTokens) !== null ? Math.floor(v.maxTokens) : null,
    maxCostUsd: posNum(v.maxCostUsd),
  };
}

export async function getFullModeCaps(database: Database): Promise<FullModeCaps> {
  const v = await getSetting(database, "full_mode_caps");
  return v === undefined ? { ...DEFAULT_FULL_CAPS } : normalizeCaps(v);
}

/**
 * Project file-sync guard (`project_file_sync`, default on): in project conversations the system prompt carries the
 * "# Project files" rule and the agent loop checks, once per run, that files changed outside the project were synced back.
 */
export async function getProjectFileSync(database: Database): Promise<boolean> {
  return (await getSetting(database, "project_file_sync")) !== false;
}

export const isTaskPlanning = (v: unknown): v is TaskPlanning => typeof v === "string" && (TASK_PLANNING_MODES as readonly string[]).includes(v);

/** Global task planning setting (`task_planning`, default auto). */
export async function getTaskPlanning(database: Database): Promise<TaskPlanning> {
  const v = await getSetting(database, "task_planning");
  return isTaskPlanning(v) ? v : DEFAULT_TASK_PLANNING;
}

/** Plan approval (`plan_approval`, default off). */
export async function getPlanApproval(database: Database): Promise<boolean> {
  return (await getSetting(database, "plan_approval")) === true;
}

/** The four guards (`guards`, each default on); unknown / malformed keys read as their default. */
export function normalizeGuards(v: unknown): GuardSettings {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const out = { ...DEFAULT_GUARDS };
  for (const k of Object.keys(DEFAULT_GUARDS) as (keyof GuardSettings)[]) if (typeof o[k] === "boolean") out[k] = o[k] as boolean;
  return out;
}

export async function getGuards(database: Database): Promise<GuardSettings> {
  return normalizeGuards(await getSetting(database, "guards"));
}

export type ModelPrices = AgentSettingsDTO["modelPrices"];

export async function getModelPrices(database: Database): Promise<ModelPrices> {
  const v = await getSetting<ModelPrices>(database, "model_prices");
  return v && typeof v === "object" ? v : {};
}

export { costOf } from "../usage";
