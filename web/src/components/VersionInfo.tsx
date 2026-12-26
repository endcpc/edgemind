/**
 * Version display: the sidebar footer line, the "page outdated" notice, and Settings → About.
 * Data: lib/version.ts (this page's bundle vs GET /api/version) and lib/update-check.ts (public GitHub API).
 */
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { CheckCircle2, ExternalLink, Loader2, RefreshCw, RotateCw, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { getLocale, t } from "@/i18n";
import { commitUrl, type UpdateResult } from "@/lib/update-check";
import { BUNDLE_BUILD, deployedBuild, loadUpdateSource, pageOutdated, reloadPage, runUpdateCheck, saveUpdateSource, useVersion } from "@/lib/version";
import type { BuildInfo } from "@edgemind/shared";

const fmtDate = (iso: string | null | undefined) => (iso && !Number.isNaN(Date.parse(iso)) ? new Date(iso).toLocaleDateString(getLocale()) : null);
const fmtDateTime = (iso: string | null | undefined) =>
  iso && !Number.isNaN(Date.parse(iso)) ? new Date(iso).toLocaleString(getLocale(), { hour12: false }) : null;

function CommitLink({ build, repo, className }: { build: BuildInfo; repo: string | undefined; className?: string }) {
  if (!build.commit) return <span className={className}>{t("version.unknown")}</span>;
  const short = build.commitShort ?? build.commit.slice(0, 7);
  if (!repo) return <span className={`font-mono ${className ?? ""}`}>{short}</span>;
  return (
    <a href={commitUrl(repo, build.commit)} target="_blank" rel="noreferrer noopener" className={`font-mono hover:underline ${className ?? ""}`}
      title={t("version.openCommit", { sha: short })} aria-label={t("version.openCommit", { sha: short })} data-testid="version-commit">
      {short}
    </a>
  );
}

/** The update status sentence (null when there is nothing to say). */
export function updateStatusText(u: UpdateResult | null, opts: { includeError?: boolean } = {}): string | null {
  if (!u) return null;
  const sha = u.latest?.sha.slice(0, 7) ?? "";
  const date = fmtDate(u.latest?.date) ?? t("version.unknown");
  switch (u.state) {
    case "upToDate": return t("version.statusUpToDate");
    case "behind": return t("version.statusBehind", { n: u.behindBy ?? 0, sha, date });
    case "ahead": return t("version.statusAhead", { n: u.aheadBy ?? 0 });
    case "diverged": return t("version.statusDiverged", { behind: u.behindBy ?? 0, ahead: u.aheadBy ?? 0, sha, date });
    case "different": return t("version.statusDifferent", { sha, date });
    case "disabled": return t("version.statusDisabled");
    case "unknown": return t("version.statusUnknown");
    case "error": return opts.includeError ? t("version.statusError") : null;
  }
}

/** Sidebar footer: "v0.1.0 · abc1234 · 2026/12/25" (+ "N commits behind" / ✓). Quiet; errors say nothing. */
export function SidebarVersion({ onNavigate }: { onNavigate?(): void }) {
  const s = useVersion();
  useEffect(() => { void loadUpdateSource(); }, []);
  const b = deployedBuild(s);
  const repo = s.source?.repo || undefined;
  const u = s.update;
  const date = fmtDate(b.builtAt);
  return (
    <div className="flex flex-wrap items-center gap-x-1.5 px-3 pb-1 pt-1.5 text-[11px] leading-4 text-muted-foreground" data-testid="sidebar-version">
      <Link to="/settings?tab=about" onClick={onNavigate} className="hover:text-foreground hover:underline" title={t("version.openSettings")}>
        {t("version.versionShort", { version: b.version })}
      </Link>
      <span aria-hidden>·</span>
      <CommitLink build={b} repo={repo} className="hover:text-foreground" />
      {date && <><span aria-hidden>·</span><span title={fmtDateTime(b.builtAt) ?? undefined}>{date}</span></>}
      {u?.state === "upToDate" && (
        <span title={t("version.statusUpToDate")} aria-label={t("version.statusUpToDate")} role="img" data-testid="version-up-to-date">
          <CheckCircle2 className="h-3 w-3 text-emerald-600 dark:text-emerald-400" aria-hidden />
        </span>
      )}
      {(u?.state === "behind" || u?.state === "diverged") && (
        <a href={u.url} target="_blank" rel="noreferrer noopener" className="text-amber-700 hover:underline dark:text-amber-400" title={updateStatusText(u) ?? undefined} data-testid="version-behind">
          {t("version.sidebarBehind", { n: u.behindBy ?? 0 })}
        </a>
      )}
    </div>
  );
}

/** Shown on every screen when this page's bundle is from another commit than the API (a cached old frontend). */
export function OutdatedPageNotice() {
  const s = useVersion();
  const [busy, setBusy] = useState(false);
  const [dismissed, setDismissed] = useState<string | null>(null);
  if (!pageOutdated(s) || dismissed === s.server?.commit) return null;
  return (
    <div role="status" data-testid="page-outdated"
      className="fixed inset-x-2 top-2 z-50 mx-auto flex max-w-xl items-center gap-2 rounded-md border border-amber-500 bg-background/95 px-3 py-2 text-sm shadow-lg backdrop-blur">
      <RotateCw className="h-4 w-4 shrink-0 text-amber-600" />
      <span className="min-w-0 flex-1">{t("version.pageOutdated")}</span>
      <Button size="sm" disabled={busy} onClick={() => { setBusy(true); void reloadPage(); }}>
        {busy && <Loader2 className="animate-spin" />} {t("version.reload")}
      </Button>
      <Button size="icon" variant="ghost" className="h-7 w-7 shrink-0" aria-label={t("common.close")} title={t("common.close")} onClick={() => setDismissed(s.server?.commit ?? null)}>
        <X />
      </Button>
    </div>
  );
}

/** Settings → About: version details, update status, update source. */
export function AboutSection() {
  const s = useVersion();
  useEffect(() => { void loadUpdateSource(); }, []);
  const b = deployedBuild(s);
  const repo = s.source?.repo || undefined;
  const outdated = pageOutdated(s);
  const [repoInput, setRepoInput] = useState("");
  const [branchInput, setBranchInput] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (s.source) {
      setRepoInput(s.source.repo);
      setBranchInput(s.source.branch);
    }
  }, [s.source]);

  async function save(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      await saveUpdateSource({ repo: repoInput.trim(), branch: branchInput.trim() });
      toast.success(t("common.saved"));
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  const status = updateStatusText(s.update, { includeError: true });
  const behind = s.update && (s.update.state === "behind" || s.update.state === "diverged" || s.update.state === "different");
  const rows: [string, ReactNode][] = [
    [t("version.version"), <span data-testid="about-version">{b.version}</span>],
    [t("version.commit"), b.commit ? <span className="inline-flex items-center gap-1"><CommitLink build={b} repo={repo} />{repo && <ExternalLink className="h-3 w-3 text-muted-foreground" />}</span> : t("version.unknown")],
    [t("version.branch"), b.branch ?? t("version.unknown")],
    [t("version.builtAt"), fmtDateTime(b.builtAt) ?? t("version.unknown")],
  ];
  if (outdated) rows.push([t("version.pageBuild"), <CommitLink build={BUNDLE_BUILD} repo={repo} />]);

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader><CardTitle>{t("version.title")}</CardTitle><CardDescription>{t("version.description")}</CardDescription></CardHeader>
        <CardContent>
          <dl className="grid max-w-md grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 text-sm">
            {rows.map(([k, v]) => (
              <div key={k} className="contents"><dt className="text-muted-foreground">{k}</dt><dd className="min-w-0 break-words">{v}</dd></div>
            ))}
          </dl>
          {outdated && (
            <div className="mt-4 flex flex-wrap items-center gap-2 text-sm text-amber-700 dark:text-amber-400">
              <span>{t("version.pageOutdated")}</span>
              <Button size="sm" variant="outline" onClick={() => void reloadPage()}><RotateCw /> {t("version.reload")}</Button>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>{t("version.updatesTitle")}</CardTitle><CardDescription>{t("version.updateSourceHint")}</CardDescription></CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center gap-3">
            <p className={`min-w-0 flex-1 text-sm ${behind ? "text-amber-700 dark:text-amber-400" : s.update?.state === "upToDate" ? "text-emerald-700 dark:text-emerald-400" : "text-muted-foreground"}`} data-testid="update-status">
              {s.checking && !s.update ? t("version.checking") : status}
              {s.update?.url && s.update.state !== "error" && s.update.state !== "disabled" && (
                <> <a href={s.update.url} target="_blank" rel="noreferrer noopener" className="inline-flex items-center align-middle hover:underline" aria-label={t("version.openCommit", { sha: s.update.latest?.sha.slice(0, 7) ?? "" })}><ExternalLink className="h-3.5 w-3.5" /></a></>
              )}
            </p>
            <Button variant="outline" size="sm" disabled={s.checking || !s.source?.repo} onClick={() => void runUpdateCheck(true)}>
              {s.checking ? <Loader2 className="animate-spin" /> : <RefreshCw />} {s.checking ? t("version.checking") : t("version.checkNow")}
            </Button>
          </div>
          {s.update && s.update.state !== "disabled" && s.update.state !== "unknown" && (
            <p className="text-xs text-muted-foreground">{t("version.lastChecked", { time: fmtDateTime(s.update.checkedAt) ?? "" })}</p>
          )}
          <form onSubmit={save} className="flex max-w-xl flex-wrap items-end gap-3">
            <div className="min-w-56 flex-1 space-y-1.5">
              <Label htmlFor="update-repo">{t("version.updateSourceRepo")}</Label>
              <Input id="update-repo" placeholder="scupro/edgemind" value={repoInput} onChange={(e) => setRepoInput(e.target.value)} autoComplete="off" spellCheck={false} />
            </div>
            <div className="w-36 space-y-1.5">
              <Label htmlFor="update-branch">{t("version.updateSourceBranch")}</Label>
              <Input id="update-branch" placeholder="main" value={branchInput} onChange={(e) => setBranchInput(e.target.value)} autoComplete="off" spellCheck={false} />
            </div>
            <Button type="submit" disabled={saving || !s.source}>{saving && <Loader2 className="animate-spin" />} {t("common.save")}</Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
