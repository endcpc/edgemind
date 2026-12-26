// Conversations, projects, models picker, agent settings, files — DTOs shared by server routes and web.
import type { PermissionMode, RiskLevel } from "./agent";

export interface ConversationDTO {
  id: string;
  title: string | null;
  projectId: string | null;
  modelId: string | null;
  permissionMode: PermissionMode | null;
  pinned: boolean;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  /** Full-text search hit (only when listing with `q`). */
  snippet?: string;
}

export interface ConversationPatch {
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  projectId?: string | null;
  modelId?: string | null;
  permissionMode?: PermissionMode | null;
}

export interface ProjectDTO {
  id: string;
  name: string;
  description: string | null;
  instructions: string | null;
  defaultModelId: string | null;
  permissionMode: PermissionMode | null;
  /** null = every tool enabled. */
  enabledTools: string[] | null;
  /** null = every enabled skill; else skill ids. */
  enabledSkills: string[] | null;
  /** null = every enabled MCP server; else server ids. */
  enabledMcpServers: string[] | null;
  /** Task planning override; null = the global setting (AgentSettingsDTO.taskPlanning). */
  taskPlanning: TaskPlanning | null;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  conversationCount?: number;
}

export interface ProjectInput {
  name?: string;
  description?: string | null;
  instructions?: string | null;
  defaultModelId?: string | null;
  permissionMode?: PermissionMode | null;
  enabledTools?: string[] | null;
  enabledSkills?: string[] | null;
  enabledMcpServers?: string[] | null;
  taskPlanning?: TaskPlanning | null;
  archived?: boolean;
}

/** One selectable chat model (enabled LLM provider + enabled model row). */
export interface ModelOptionDTO {
  id: string;
  modelId: string;
  displayName: string | null;
  providerId: string;
  providerName: string;
  capabilities: Record<string, boolean>;
  contextLength: number | null;
}

export interface ToolInfoDTO {
  name: string;
  description: string;
  risk: RiskLevel;
  /** ask_user etc.: pauses the run for user input. */
  interactive?: boolean;
  /** Only offered inside a project (file_* tools). */
  projectOnly?: boolean;
}

/** Caps applied only while a run executes in 全部權限 (full) mode. 0 / null = no cap. */
export interface FullModeCaps {
  maxSteps: number | null;
  /** Input + output tokens of one run. */
  maxTokens: number | null;
  /** USD for one run, using per-model prices (settings `model_prices`, USD per 1M tokens). */
  maxCostUsd: number | null;
}

export interface AgentSettingsDTO {
  defaultModelId: string | null;
  maxSteps: number;
  fullModeCaps: FullModeCaps;
  /** modelRowId → { input, output, cachedInput? } USD per 1M tokens (cachedInput defaults to input). */
  modelPrices: Record<string, { input: number; output: number; cachedInput?: number }>;
  /** Model used for automatic titles (null = the conversation's model). */
  titleModelId: string | null;
  /**
   * Project conversations: tell the model project files are the deliverable and, before a run ends, remind it once to
   * sync files it changed outside the project (MCP, http_request …) back into them. Default true.
   */
  projectFileSync: boolean;
  /**
   * Task planning: `off` = no plan gate; `auto` (default) = state-changing calls (project file writes, http_request
   * writes, MCP tools not marked read-only, browser-side tools, code_run, agent_delegate, image generation) need a plan
   * written with todo in this run first; `always` = every tool that isn't read-only needs it. Projects can override it.
   */
  taskPlanning: TaskPlanning;
  /** Pause interactive runs after their first plan for the user's review (approve / describe changes). Default false. */
  planApproval: boolean;
  /** The four agent guards, each default true. */
  guards: GuardSettings;
}

export const TASK_PLANNING_MODES = ["off", "auto", "always"] as const;
export type TaskPlanning = (typeof TASK_PLANNING_MODES)[number];
export const DEFAULT_TASK_PLANNING: TaskPlanning = "auto";

export interface GuardSettings {
  /** Overwriting / editing an existing project file needs a read of it (or the model's own write) first. */
  readBeforeWrite: boolean;
  /** Refuse writes that shrink a file a lot or contain placeholder lines unless allowShrink + reason are given. */
  truncation: boolean;
  /** Block a call that keeps failing the same way. */
  repeatedFailures: boolean;
  /** After changing a code / config file, verify it before finishing. */
  verifyChanges: boolean;
}
export const DEFAULT_GUARDS: GuardSettings = { readBeforeWrite: true, truncation: true, repeatedFailures: true, verifyChanges: true };

/** One to-do item of the model's plan (the `todo` tool; GET /conversations/:id/messages `todos`). */
export interface TodoItemDTO {
  id?: string;
  content: string;
  status: "pending" | "in_progress" | "done";
  /** How a done item was verified. */
  verification?: string;
}

export interface FileDTO {
  id: string;
  projectId: string | null;
  conversationId: string | null;
  scope: string;
  path: string;
  mime: string | null;
  size: number;
  version: number;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface FileVersionDTO {
  version: number;
  size: number;
  sha256: string | null;
  createdAt: string;
}

/** POST /api/uploads response. Single PUT for small files, multipart (browser → S3 parts) for big ones. */
export type UploadTicket =
  | { fileId: string; method: "put"; url: string; headers: Record<string, string> }
  | { fileId: string; method: "multipart"; partSize: number; parts: { partNumber: number; url: string }[] };
