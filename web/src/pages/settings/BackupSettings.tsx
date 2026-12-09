import { useRef, useState } from "react";
import { AlertTriangle, Download, Loader2, Upload } from "lucide-react";
import { toast } from "sonner";
import {
  BACKUP_MIN_PASSPHRASE, BACKUP_REPLACE_CONFIRM, readBackupManifest, runBackupExport, runBackupImport,
  type ArchiveReader, type BackupCheckResponse, type BackupImportMode, type BackupManifest, type BackupProgress, type ImportResult,
} from "@edgemind/shared";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { api } from "@/lib/api";
import { backupFileName, browserTransport, openZipReader, openZipWriter } from "@/lib/backup";

const TABLE_LABELS: Record<string, string> = {
  settings: "一般設定",
  providers: "供應商",
  models: "模型",
  projects: "專案",
  conversations: "對話",
  messages: "訊息（含分支）",
  files: "檔案",
  file_versions: "檔案舊版本",
  kb_collections: "知識庫",
  kb_documents: "知識庫文件",
  kb_chunks: "知識庫切塊",
  memories: "記憶",
  skills: "Skills",
  mcp_servers: "MCP 伺服器",
  mcp_tools: "MCP 工具",
  tool_policies: "工具權限",
  secrets: "密鑰",
  scheduled_tasks: "排程任務",
  scheduled_task_runs: "排程執行紀錄",
  usage_logs: "用量紀錄",
};
const label = (t: string) => TABLE_LABELS[t] ?? t;

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

function progressText(p: BackupProgress | null): string {
  if (!p) return "";
  const what = p.phase === "rows" ? `資料：${label(p.label)}` : p.phase === "objects" ? "檔案" : p.phase === "markdown" ? "Markdown 對話" : p.label;
  return p.total ? `${what}（${p.done}/${p.total}）` : what;
}

function Toggle({ id, checked, onChange, disabled, children }: { id: string; checked: boolean; onChange(v: boolean): void; disabled?: boolean; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-3">
      <Switch id={id} checked={checked} onCheckedChange={onChange} disabled={disabled} className="mt-0.5" />
      <Label htmlFor={id} className="font-normal leading-snug">{children}</Label>
    </div>
  );
}

export function BackupSection() {
  return (
    <div className="space-y-4">
      <ExportCard />
      <ImportCard />
    </div>
  );
}

function ExportCard() {
  const [files, setFiles] = useState(true);
  const [versions, setVersions] = useState(true);
  const [secrets, setSecrets] = useState(true);
  const [usage, setUsage] = useState(false);
  const [markdown, setMarkdown] = useState(true);
  const [pass, setPass] = useState("");
  const [pass2, setPass2] = useState("");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<BackupProgress | null>(null);

  async function run() {
    if (secrets) {
      if (pass.length < BACKUP_MIN_PASSPHRASE) return toast.error(`備份密碼至少需要 ${BACKUP_MIN_PASSPHRASE} 個字元`);
      if (pass !== pass2) return toast.error("兩次輸入的備份密碼不一致");
    }
    setBusy(true);
    setProgress({ phase: "start", label: "準備中", done: 0, total: 0 });
    let writer: Awaited<ReturnType<typeof openZipWriter>> | null = null;
    try {
      writer = await openZipWriter(backupFileName());
      const { manifest } = await runBackupExport(
        browserTransport,
        { includeFiles: files, includeFileVersions: files && versions, includeSecrets: secrets, includeUsage: usage, includeMarkdown: markdown, passphrase: secrets ? pass : undefined },
        writer,
        setProgress,
      );
      await writer.finish();
      const rows = manifest.tables.reduce((n, t) => n + t.rows, 0);
      toast.success(`備份完成：${rows} 筆資料、${manifest.objects.count} 個檔案（${formatBytes(manifest.objects.bytes)}）`);
      for (const w of manifest.warnings) toast.warning(w);
      setPass("");
      setPass2("");
    } catch (e) {
      await writer?.abort();
      if ((e as Error).message !== "已取消") toast.error(`備份失敗：${(e as Error).message}`);
    } finally {
      setBusy(false);
      setProgress(null);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>匯出備份</CardTitle>
        <CardDescription>
          把設定、供應商、對話（含所有分支）、專案、知識庫、記憶、Skills、MCP、權限、排程與檔案打包成一個 zip。
          備份檔由瀏覽器分批下載並組合，不受伺服器函式的大小與時間限制。
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <div className="space-y-3">
          <Toggle id="bk-files" checked={files} onChange={setFiles} disabled={busy}>包含檔案（專案檔案、聊天附件、知識庫原始檔）</Toggle>
          <Toggle id="bk-versions" checked={files && versions} onChange={setVersions} disabled={busy || !files}>包含檔案的舊版本</Toggle>
          <Toggle id="bk-md" checked={markdown} onChange={setMarkdown} disabled={busy}>另外把所有對話存成 Markdown（方便閱讀，還原時不使用）</Toggle>
          <Toggle id="bk-usage" checked={usage} onChange={setUsage} disabled={busy}>包含用量紀錄</Toggle>
          <Toggle id="bk-secrets" checked={secrets} onChange={setSecrets} disabled={busy}>包含 API 金鑰與密鑰（以備份密碼加密）</Toggle>
        </div>
        {secrets && (
          <div className="grid max-w-md gap-3 rounded-md border p-3">
            <p className="text-xs text-muted-foreground">
              金鑰會先用目前的 ENCRYPTION_KEY 解密，再以這組備份密碼（PBKDF2 + AES-256-GCM）重新加密，因此可以還原到 ENCRYPTION_KEY 不同的部署。
              備份密碼不會被儲存；忘記密碼就無法還原金鑰。
            </p>
            <div className="space-y-1.5"><Label htmlFor="bk-pass">備份密碼</Label><Input id="bk-pass" type="password" autoComplete="new-password" value={pass} onChange={(e) => setPass(e.target.value)} disabled={busy} /></div>
            <div className="space-y-1.5"><Label htmlFor="bk-pass2">再次輸入備份密碼</Label><Input id="bk-pass2" type="password" autoComplete="new-password" value={pass2} onChange={(e) => setPass2(e.target.value)} disabled={busy} /></div>
          </div>
        )}
        <p className="text-xs text-muted-foreground">不包含：登入密碼、登入工作階段、稽核紀錄、執行中的狀態，以及知識庫向量（還原後會重新建立索引）。</p>
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={run} disabled={busy}>{busy ? <Loader2 className="animate-spin" /> : <Download />} 下載備份</Button>
          {busy && <span className="text-xs text-muted-foreground">{progressText(progress)}</span>}
        </div>
      </CardContent>
    </Card>
  );
}

interface Loaded {
  name: string;
  reader: ArchiveReader;
  manifest: BackupManifest;
  check: BackupCheckResponse;
}

function ImportCard() {
  const input = useRef<HTMLInputElement>(null);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [reading, setReading] = useState(false);
  const [mode, setMode] = useState<BackupImportMode>("merge");
  const [confirmText, setConfirmText] = useState("");
  const [pass, setPass] = useState("");
  const [withSecrets, setWithSecrets] = useState(true);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<BackupProgress | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);

  async function pick(file: File | undefined) {
    if (!file) return;
    setReading(true);
    setLoaded(null);
    setResult(null);
    try {
      const reader = await openZipReader(file);
      const manifest = await readBackupManifest(reader);
      const check = await api<BackupCheckResponse>("/backup/import/check", { method: "POST", body: { manifest } });
      setLoaded({ name: file.name, reader, manifest, check });
      setWithSecrets(!!manifest.secrets);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setReading(false);
      if (input.current) input.current.value = "";
    }
  }

  async function run() {
    if (!loaded) return;
    if (mode === "replace" && confirmText !== BACKUP_REPLACE_CONFIRM) return toast.error(`請輸入「${BACKUP_REPLACE_CONFIRM}」確認`);
    const secrets = !!loaded.manifest.secrets && withSecrets;
    if (secrets && !pass) return toast.error("請輸入備份密碼，或關閉「還原 API 金鑰與密鑰」");
    setBusy(true);
    setResult(null);
    try {
      const r = await runBackupImport(browserTransport, loaded.reader, { mode, confirm: mode === "replace" ? confirmText : undefined, passphrase: secrets ? pass : undefined, importSecrets: secrets }, setProgress);
      // Knowledge-base vectors are not in the backup: start re-indexing (needs the embedding provider's key).
      for (const id of r.reindex) await api(`/kb/collections/${id}/index/resume`, { method: "POST", body: {} }).catch(() => {});
      setResult(r);
      toast.success("還原完成，重新整理頁面即可看到還原的資料");
    } catch (e) {
      toast.error(`還原失敗：${(e as Error).message}。已完成的部分會保留；用「合併」模式再還原一次即可接續。`);
    } finally {
      setBusy(false);
      setProgress(null);
      setPass("");
    }
  }

  const m = loaded?.manifest;
  return (
    <Card>
      <CardHeader>
        <CardTitle>還原備份</CardTitle>
        <CardDescription>選擇 EdgeMind 備份檔（.zip），先預覽內容再決定合併或取代。</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        <input ref={input} type="file" accept=".zip,application/zip" className="hidden" onChange={(e) => pick(e.target.files?.[0])} />
        <Button variant="outline" onClick={() => input.current?.click()} disabled={reading || busy}>
          {reading ? <Loader2 className="animate-spin" /> : <Upload />} 選擇備份檔
        </Button>

        {loaded && m && (
          <div className="space-y-4">
            <div className="grid grid-cols-[7rem_1fr] gap-y-1">
              <span className="text-muted-foreground">檔案</span><span className="break-all">{loaded.name}</span>
              <span className="text-muted-foreground">建立時間</span><span>{new Date(m.createdAt).toLocaleString()}</span>
              <span className="text-muted-foreground">版本</span><span>EdgeMind {m.appVersion}・資料庫 {m.schema.lastMigration}</span>
              <span className="text-muted-foreground">檔案</span><span>{m.options.includeFiles ? `${m.objects.count} 個（${formatBytes(m.objects.bytes)}）` : "未包含"}</span>
              <span className="text-muted-foreground">金鑰</span><span>{m.secrets ? "已加密包含" : "未包含"}</span>
            </div>

            <div className="overflow-x-auto rounded-md border">
              <table className="w-full text-left text-xs">
                <thead className="bg-muted/50 text-muted-foreground">
                  <tr><th className="px-3 py-1.5 font-medium">項目</th><th className="px-3 py-1.5 text-right font-medium">備份中</th><th className="px-3 py-1.5 text-right font-medium">目前</th></tr>
                </thead>
                <tbody>
                  {m.tables.map((t) => (
                    <tr key={t.name} className="border-t">
                      <td className="px-3 py-1">{label(t.name)}</td>
                      <td className="px-3 py-1 text-right tabular-nums">{t.rows}</td>
                      <td className="px-3 py-1 text-right tabular-nums">{loaded.check.current[t.name] ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {loaded.check.issues.map((x) => <p key={x} className="flex items-start gap-2 text-destructive"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />{x}</p>)}
            {[...m.warnings, ...loaded.check.warnings].map((x) => <p key={x} className="text-xs text-amber-600">{x}</p>)}

            {loaded.check.ok && (
              <>
                <fieldset className="space-y-2">
                  <legend className="mb-1 font-medium">還原模式</legend>
                  <label className="flex items-start gap-2">
                    <input type="radio" name="bk-mode" className="mt-1" checked={mode === "merge"} onChange={() => setMode("merge")} disabled={busy} />
                    <span><span className="font-medium">合併</span>：保留目前的資料，只加入備份中還沒有的項目（相同 ID 的項目會略過）。</span>
                  </label>
                  <label className="flex items-start gap-2">
                    <input type="radio" name="bk-mode" className="mt-1" checked={mode === "replace"} onChange={() => setMode("replace")} disabled={busy} />
                    <span><span className="font-medium">取代</span>：先清除目前所有資料（對話、專案、檔案、設定、密鑰…），再還原備份。登入密碼不受影響。</span>
                  </label>
                </fieldset>
                {mode === "replace" && (
                  <div className="max-w-sm space-y-1.5 rounded-md border border-destructive/40 p-3">
                    <Label htmlFor="bk-confirm">此動作無法復原。請輸入「{BACKUP_REPLACE_CONFIRM}」確認</Label>
                    <Input id="bk-confirm" value={confirmText} onChange={(e) => setConfirmText(e.target.value)} disabled={busy} />
                  </div>
                )}
                {m.secrets && (
                  <div className="max-w-sm space-y-3">
                    <Toggle id="bk-restore-secrets" checked={withSecrets} onChange={setWithSecrets} disabled={busy}>還原 API 金鑰與密鑰</Toggle>
                    {withSecrets && (
                      <div className="space-y-1.5"><Label htmlFor="bk-ipass">備份密碼</Label><Input id="bk-ipass" type="password" autoComplete="off" value={pass} onChange={(e) => setPass(e.target.value)} disabled={busy} /></div>
                    )}
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-3">
                  <Button variant={mode === "replace" ? "destructive" : "default"} onClick={run} disabled={busy || (mode === "replace" && confirmText !== BACKUP_REPLACE_CONFIRM)}>
                    {busy && <Loader2 className="animate-spin" />} 開始還原
                  </Button>
                  {busy && <span className="text-xs text-muted-foreground">{progressText(progress)}</span>}
                </div>
              </>
            )}
          </div>
        )}

        {result && (
          <div className="space-y-1 rounded-md border p-3 text-xs">
            <p className="font-medium">還原結果</p>
            {Object.keys(result.inserted).map((t) => (
              <p key={t}>{label(t)}：新增 {result.inserted[t]}{result.skipped[t] ? `，略過 ${result.skipped[t]}` : ""}</p>
            ))}
            <p>檔案：上傳 {result.objects.uploaded}{result.objects.skipped ? `，略過 ${result.objects.skipped}` : ""}{result.objects.failed.length ? `，失敗 ${result.objects.failed.length}` : ""}</p>
            {result.reindex.length > 0 && <p>知識庫向量正在重新建立索引（{result.reindex.length} 個知識庫）。</p>}
            {[...new Set(result.warnings)].map((w) => <p key={w} className="text-amber-600">{w}</p>)}
            <Button size="sm" variant="outline" className="mt-2" onClick={() => location.reload()}>重新整理頁面</Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
