/**
 * Version of this page's bundle vs the deployment's API, and the GitHub update check (see update-check.ts).
 * One small module-level store, read with useVersion(); App starts the watch once.
 */
import { useSyncExternalStore } from "react";
import type { BuildInfo, UpdateSourceDTO } from "@edgemind/shared";
import { api } from "@/lib/api";
import { checkForUpdate, isPageOutdated, type UpdateResult } from "@/lib/update-check";

declare const __EDGEMIND_BUILD__: BuildInfo | undefined;

/** Stamped into the bundle by Vite `define` (web/vite.config.ts); unknown under plain vitest. */
export const BUNDLE_BUILD: BuildInfo =
  typeof __EDGEMIND_BUILD__ !== "undefined" && __EDGEMIND_BUILD__
    ? __EDGEMIND_BUILD__
    : { version: "0.0.0", commit: null, commitShort: null, branch: null, builtAt: null };

export interface VersionState {
  /** The API's build (null until /api/status or /api/version answered, or on an old server without it). */
  server: BuildInfo | null;
  /** Update source (null until loaded: needs sign-in). */
  source: UpdateSourceDTO | null;
  update: UpdateResult | null;
  checking: boolean;
}

let state: VersionState = { server: null, source: null, update: null, checking: false };
const listeners = new Set<() => void>();
function set(patch: Partial<VersionState>) {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export function useVersion(): VersionState {
  return useSyncExternalStore(subscribe, () => state, () => state);
}

/** True when this page was built from another commit than the API now serving it (a cached old frontend). */
export const pageOutdated = (s: VersionState) => isPageOutdated(BUNDLE_BUILD, s.server);

/** The commit the deployment runs: the API's, else this page's. */
export const deployedBuild = (s: VersionState): BuildInfo => s.server ?? BUNDLE_BUILD;

export function reportServerBuild(b: BuildInfo | undefined | null) {
  if (!b || typeof b !== "object") return;
  const changed = b.commit !== state.server?.commit;
  set({ server: b });
  if (changed && state.source) void runUpdateCheck();
}

/** Re-reads GET /api/version (public; no 401 handling, failures ignored). */
export async function refreshServerBuild(): Promise<void> {
  try {
    const res = await fetch("/api/version", { credentials: "same-origin", cache: "no-store" });
    if (res.ok) reportServerBuild((await res.json()) as BuildInfo);
  } catch {
    /* offline: keep what we know */
  }
}

let watching = false;
/** Re-checks the API's build every 15 minutes and when the tab comes back, so a deploy under an open tab is noticed. */
export function startVersionWatch() {
  if (watching || typeof window === "undefined") return;
  watching = true;
  let last = Date.now();
  const tick = () => {
    last = Date.now();
    void refreshServerBuild();
  };
  setInterval(tick, 15 * 60_000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && Date.now() - last > 60_000) tick();
  });
}

let checkSeq = 0;
export async function runUpdateCheck(force = false): Promise<void> {
  const seq = ++checkSeq;
  set({ checking: true });
  try {
    const update = await checkForUpdate({ source: state.source, deployed: deployedBuild(state).commit, force });
    if (seq === checkSeq) set({ update }); // a newer check (other source / deployed commit) wins
  } finally {
    if (seq === checkSeq) set({ checking: false });
  }
}

let sourceLoad: Promise<void> | null = null;
/** Loads the update source (signed in) and runs the (cached) check. Once per page load unless `again`. */
export function loadUpdateSource(again = false): Promise<void> {
  if (sourceLoad && !again) return sourceLoad;
  sourceLoad = api<UpdateSourceDTO>("/settings/update-source")
    .then((source) => {
      set({ source });
      return runUpdateCheck();
    })
    .catch(() => {
      sourceLoad = null; // e.g. an old server without the endpoint: stay silent, retry on the next call
    });
  return sourceLoad;
}

export async function saveUpdateSource(v: UpdateSourceDTO): Promise<UpdateSourceDTO> {
  const source = await api<UpdateSourceDTO>("/settings/update-source", { method: "PUT", body: v });
  set({ source });
  await runUpdateCheck(true);
  return source;
}

/** Reload past any cached shell: ask the service worker to update first (navigations are network-first anyway). */
export async function reloadPage(): Promise<void> {
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    await Promise.race([reg?.update(), new Promise((r) => setTimeout(r, 1500))]);
  } catch {
    /* no service worker */
  }
  window.location.reload();
}
