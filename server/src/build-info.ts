/**
 * Version info of this build. server/src/build-info.generated.json is written by scripts/build-info.mjs (on install
 * and at the start of every `npm run build*`, git-ignored) and bundled into every server target, so the API reports
 * the commit it was built from even where no git or platform env exists at runtime.
 */
import type { BuildInfo } from "../../shared/src/index";
import generated from "./build-info.generated.json";

const SHA = /^[0-9a-f]{7,40}$/;

/** Defensive copy: a hand-edited / partial file degrades to nulls instead of breaking /api/status. */
export function sanitizeBuildInfo(v: unknown): BuildInfo {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const commit = typeof o.commit === "string" && SHA.test(o.commit.toLowerCase()) ? o.commit.toLowerCase() : null;
  const builtAt = typeof o.builtAt === "string" && !Number.isNaN(Date.parse(o.builtAt)) ? new Date(o.builtAt).toISOString() : null;
  return {
    version: typeof o.version === "string" && o.version ? o.version : "0.0.0",
    commit,
    commitShort: commit ? commit.slice(0, 7) : null,
    branch: typeof o.branch === "string" && o.branch ? o.branch.slice(0, 200) : null,
    builtAt,
  };
}

export const BUILD_INFO: BuildInfo = Object.freeze(sanitizeBuildInfo(generated));
