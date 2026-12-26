/** Types for scripts/build-info.mjs (imported by server/test/build-info.test.ts and web/vite.config.ts). */
export interface ResolvedBuildInfo {
  version: string;
  commit: string | null;
  commitShort: string | null;
  branch: string | null;
  builtAt: string;
}
export const ROOT: string;
export const OUT_FILE: string;
export const COMMIT_ENV: string[];
export const BRANCH_ENV: string[];
export function normalizeCommit(v: unknown): string | null;
export function normalizeBranch(v: unknown): string | null;
export function runGit(args: string[], cwd?: string): string | null;
export function resolveBuildInfo(opts?: {
  env?: Record<string, string | undefined>;
  git?: (args: string[]) => string | null;
  now?: Date;
  version?: string;
}): ResolvedBuildInfo;
export function readPackageVersion(root?: string): string;
export function writeBuildInfo(opts?: { env?: Record<string, string | undefined>; file?: string }): ResolvedBuildInfo;
export function readBuildInfo(file?: string): ResolvedBuildInfo | null;
