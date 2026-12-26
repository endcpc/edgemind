import type { ProviderType } from "./providers";

export interface EnvIssue {
  key: string;
  problem: "missing" | "invalid";
  hint: string;
}

export interface StatusResponse {
  env: { ok: boolean; issues: EnvIssue[] };
  db: { ok: boolean; error?: string; migrated?: boolean };
  setupRequired: boolean;
  authenticated: boolean;
  version: string;
  /** Build of the API that answered (absent on servers older than this field). */
  build?: BuildInfo;
}

/**
 * Version info stamped at build time (scripts/build-info.mjs). `commit` is the full SHA or null when the build had
 * no commit source (shown as "unknown"); `builtAt` is ISO 8601 UTC. Public: GET /api/version and /api/status.
 */
export interface BuildInfo {
  version: string;
  commit: string | null;
  commitShort: string | null;
  branch: string | null;
  builtAt: string | null;
}

/** Where the web UI checks for newer commits (GET/PUT /api/settings/update-source). `repo` "" ⇒ check disabled. */
export interface UpdateSourceDTO {
  repo: string;
  branch: string;
}

export interface ProviderDTO {
  id: string;
  type: ProviderType;
  kind: string;
  name: string;
  baseUrl: string;
  /** Never the key itself: masked preview like "sk-…a1b2" or null. */
  apiKeyPreview: string | null;
  hasApiKey: boolean;
  enabled: boolean;
  priority: number;
  config: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

export interface ProviderInput {
  type: ProviderType;
  kind: string;
  name: string;
  baseUrl?: string;
  /** undefined = keep existing; "" = clear; string = set. */
  apiKey?: string;
  enabled?: boolean;
  priority?: number;
  config?: Record<string, string>;
}

export interface ModelInfo {
  id: string;
  name?: string;
  contextLength?: number;
}

export interface TestResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  detail?: Record<string, unknown>;
}

export const CSRF_HEADER = "x-csrf-token";
export const CSRF_COOKIE = "em_csrf";
export const SESSION_COOKIE = "em_session";
