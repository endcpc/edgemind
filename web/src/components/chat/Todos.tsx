/**
 * To-do UI: the panel above the composer (the model's current plan, live from todo results, rebuilt from the
 * conversation's `todos` after a reload), the compact todo tool card ("Updated the to-do list 1/3") and the plan review
 * card (setting planApproval).
 */
import { useEffect, useState } from "react";
import { Check, ChevronDown, ChevronRight, Circle, ClipboardCheck, ListTodo, Loader2, ShieldAlert, X } from "lucide-react";
import type { PendingApprovalDTO } from "@edgemind/shared";
import { Button } from "@/components/ui/button";
import { allDone, parseTodos, todoCallView, todoProgress, type TodoItem } from "@/lib/todos";
import { cn } from "@/lib/utils";
import { t } from "@/i18n";

function StatusIcon({ status }: { status: TodoItem["status"] }) {
  if (status === "done") return <Check className="h-3.5 w-3.5 shrink-0 text-emerald-600" aria-label={t("todo.statusDone")} />;
  if (status === "in_progress") return <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" aria-label={t("todo.statusInProgress")} />;
  return <Circle className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-label={t("todo.statusPending")} />;
}

/** The items; a done item with a verification expands to show it when clicked. */
export function TodoList({ items }: { items: TodoItem[] }) {
  const [open, setOpen] = useState<number | null>(null);
  return (
    <ol className="space-y-0.5" data-testid="todo-items">
      {items.map((it, i) => {
        const canOpen = it.status === "done" && !!it.verification;
        return (
          <li key={it.id ?? i} data-status={it.status}>
            <button type="button" disabled={!canOpen} onClick={() => setOpen((o) => (o === i ? null : i))}
              className={cn("flex w-full items-start gap-2 rounded px-1 py-0.5 text-left", canOpen && "hover:bg-accent", it.status === "done" && "text-muted-foreground")}>
              <span className="mt-0.5"><StatusIcon status={it.status} /></span>
              <span className={cn("min-w-0 flex-1 break-words", it.status === "done" && "line-through decoration-muted-foreground/50")}>{it.content}</span>
            </button>
            {canOpen && open === i && (
              <div className="ml-6 mt-0.5 rounded bg-muted/50 px-2 py-1 text-xs text-muted-foreground" data-testid="todo-verification">
                <span className="font-medium">{t("todo.verification")}</span> {it.verification}
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/** "To-do list n/m" above the composer; folds itself once every item is done (click to unfold). */
export function TodoPanel({ items }: { items: TodoItem[] | null }) {
  const done = !!items && allDone(items);
  const [open, setOpen] = useState(!done);
  useEffect(() => setOpen(!done), [done]);
  if (!items?.length) return null;
  const p = todoProgress(items);
  return (
    <div className="mb-2 rounded-lg border bg-card text-sm" data-testid="todo-panel" data-folded={open ? "false" : "true"}>
      <button type="button" className="flex w-full items-center gap-2 px-3 py-1.5 text-left" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        {open ? <ChevronDown className="h-4 w-4 shrink-0" /> : <ChevronRight className="h-4 w-4 shrink-0" />}
        <ListTodo className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="font-medium">{t("todo.panelTitle", { done: p.done, total: p.total })}</span>
        {done && <Check className="ml-auto h-4 w-4 text-emerald-600" />}
      </button>
      {open && <div className="max-h-56 overflow-y-auto border-t px-2 py-1.5">{<TodoList items={items} />}</div>}
    </div>
  );
}

/** A todo tool call in the transcript: a compact line instead of raw JSON; click to see the list. */
export function TodoToolCard({ args, result, isError, waiting, interrupted }: { args: unknown; result?: unknown; isError?: boolean; waiting?: boolean; interrupted?: boolean }) {
  const [open, setOpen] = useState(false);
  const v = todoCallView(args, result, isError);
  const fromArgs = parseTodos((args as { items?: unknown })?.items) ?? [];
  const items = v.kind === "write" || v.kind === "read" ? v.items : fromArgs;
  let label: string;
  let icon = <ClipboardCheck className="h-4 w-4 shrink-0 text-muted-foreground" />;
  if (v.kind === "error") {
    label = t("todo.failed");
    icon = <X className="h-4 w-4 shrink-0 text-destructive" />;
  } else if (v.kind === "pending") {
    label = waiting ? t("todo.waitingReview") : interrupted ? t("todo.notUpdated") : t("todo.updating");
    icon = waiting ? <ShieldAlert className="h-4 w-4 shrink-0 text-amber-600" /> : interrupted ? icon : <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" />;
  } else if (v.kind === "read") label = t("todo.read", { done: v.done, total: v.total });
  else label = t("todo.updated", { done: v.done, total: v.total });
  return (
    <div className="my-2 rounded-lg border text-sm" data-testid="todo-card" data-kind={v.kind}>
      <button type="button" className="flex w-full items-center gap-2 px-3 py-1.5 text-left" onClick={() => setOpen((o) => !o)}>
        {open ? <ChevronDown className="h-4 w-4 shrink-0" /> : <ChevronRight className="h-4 w-4 shrink-0" />}
        {icon}
        <span className="truncate">{label}</span>
        {v.kind === "write" && v.approved === true && <span className="ml-auto shrink-0 text-xs text-emerald-700 dark:text-emerald-400">{t("todo.planApproved")}</span>}
        {v.kind === "write" && v.approved === false && <span className="ml-auto shrink-0 text-xs text-amber-700 dark:text-amber-400">{t("todo.changesRequestedShort")}</span>}
      </button>
      {open && (
        <div className="space-y-1.5 border-t px-3 py-2">
          {v.kind === "error" && <div className="whitespace-pre-wrap text-xs text-destructive">{v.message}</div>}
          {v.kind === "write" && v.changes && <div className="text-xs text-muted-foreground">{t("todo.changesRequested", { changes: v.changes })}</div>}
          {items.length > 0 && <TodoList items={items} />}
        </div>
      )}
    </div>
  );
}

/** Plan review (setting planApproval): approve, or describe what should change. */
export function PlanReviewCard({ a, onApprove, onChanges }: { a: PendingApprovalDTO; onApprove(): Promise<void>; onChanges(text: string): Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const items = parseTodos((a.args as { items?: unknown })?.items) ?? [];
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="my-2 rounded-lg border border-primary/40 bg-primary/5 p-3 text-sm" data-testid="plan-review">
      <div className="mb-1 flex items-center gap-2 font-medium"><ListTodo className="h-4 w-4 text-primary" /> {t("plan.reviewTitle")}</div>
      <div className="mb-2 text-xs text-muted-foreground">{t("plan.reviewHint")}</div>
      <div className="mb-3 rounded border bg-background px-2 py-1.5"><TodoList items={items} /></div>
      {editing ? (
        <div className="flex gap-2">
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={2} placeholder={t("plan.changesPlaceholder")} autoFocus
            className="min-h-9 flex-1 resize-y rounded-md border bg-background px-3 py-1.5 text-sm" />
          <div className="flex flex-col gap-1">
            <Button size="sm" disabled={busy || !text.trim()} onClick={() => run(() => onChanges(text.trim()))}>{t("plan.sendChanges")}</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(false)}>{t("common.cancel")}</Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={busy} onClick={() => run(onApprove)}>{t("plan.approve")}</Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => setEditing(true)}>{t("plan.describeChanges")}</Button>
        </div>
      )}
    </div>
  );
}
