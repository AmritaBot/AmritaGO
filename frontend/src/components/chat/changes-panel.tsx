import { ChevronRightIcon, FileDiffIcon, Loader2Icon, RefreshCwIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { request } from "@/lib/api";
import { cn } from "@/lib/utils";

type FileChange = {
  path: string;
  kind: "A" | "D" | "M";
  added?: number;
  removed?: number;
  diff?: string[];
  reason?: string;
};

type Turn = { time: number; entry_id: string; files: FileChange[]; partial: boolean };
const operation = { A: "新增", D: "删除", M: "修改" };

function FileRow({ file }: { file: FileChange }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="border-b last:border-none">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex w-full items-center gap-1.5 rounded-md px-1 py-2 text-left hover:bg-muted">
        <ChevronRightIcon className={cn("size-3.5 shrink-0 text-muted-foreground", open && "rotate-90")} />
        <span className="shrink-0 text-[11px] text-muted-foreground">{operation[file.kind]}</span>
        <bdi title={file.path} className="min-w-0 flex-1 truncate font-mono" dir="ltr">{file.path}</bdi>
        {file.added != null && <span className="shrink-0 font-mono tabular-nums text-primary">+{file.added}</span>}
        {file.removed != null && <span className="shrink-0 font-mono tabular-nums text-destructive">−{file.removed}</span>}
      </button>
      {open && <div className="mb-2 overflow-hidden rounded-md border">
        <bdi className="block break-all border-b bg-muted/40 p-2 font-mono" dir="ltr">{file.path}</bdi>
        {!file.diff?.length ? <p className="p-2 text-muted-foreground">{file.reason || "空文件"}</p> : (
          <pre className="max-h-96 overflow-auto py-1 text-[11px] leading-5" tabIndex={0} dir="ltr">
            {file.diff.map((line, i) => <span key={i} className={cn("block min-h-5 w-max min-w-full px-2", line.startsWith("+") && "bg-primary/10 text-primary", line.startsWith("-") && "bg-destructive/10 text-destructive", line.startsWith("@@") && "bg-muted text-muted-foreground")}>{line}</span>)}
          </pre>
        )}
      </div>}
    </div>
  );
}

export function ChangesPanel({ sessionId, busy }: { sessionId: string; busy: boolean }) {
  return <SessionChanges key={sessionId} sessionId={sessionId} busy={busy} />;
}

function SessionChanges({ sessionId, busy }: { sessionId: string; busy: boolean }) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [selected, setSelected] = useState(0);
  const [version, refresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setFailed(false);
    request<{ turns: Turn[] }>(`/sessions/${encodeURIComponent(sessionId)}/changes`, { signal: controller.signal })
      .then(({ turns }) => {
        if (controller.signal.aborted) return;
        setTurns(turns);
        setSelected(0);
      })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [sessionId, busy, version]);
  const turn = turns[selected];
  return (
    <section className="min-w-0 space-y-3 p-3 text-xs">
      <div className="flex items-center gap-2">
        <FileDiffIcon className="size-4 text-muted-foreground" />
        <h3 className="flex-1 font-medium">工作区变更</h3>
        <button type="button" aria-label="刷新文件变更" disabled={loading} onClick={() => refresh((n) => n + 1)} className="rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground">
          {loading ? <Loader2Icon className="size-3.5 animate-spin" /> : <RefreshCwIcon className="size-3.5" />}
        </button>
      </div>
      {busy && <p role="status" className="text-muted-foreground">当前回合结束后更新变更。</p>}
      {failed ? <p role="alert">无法读取变更，请检查工作区后刷新。</p> : turn ? <>
        <select aria-label="选择变更回合" className="w-full rounded-md border bg-background px-2 py-1.5" value={selected} onChange={(e) => setSelected(Number(e.target.value))}>
          {turns.map((item, i) => <option key={item.time} value={i}>{i === 0 ? "最近 · " : ""}{new Date(item.time * 1000).toLocaleString()} · {item.files.length} 个文件</option>)}
        </select>
        {turn.partial && <p className="text-muted-foreground">部分文件超出扫描范围或不可读取，结果可能不完整。</p>}
        <div key={turn.time}>{turn.files.length ? turn.files.map((file) => <FileRow key={file.path} file={file} />) : <p className="py-4 text-center text-muted-foreground">该回合未检测到文件变更</p>}</div>
      </> : !loading && <p className="py-4 text-center text-muted-foreground">暂无可查看的变更</p>}
      <p className="border-t pt-3 text-[11px] leading-relaxed text-muted-foreground">仅比较可写回合开始和结束时的工作区快照，可能包含同时发生的其他编辑。忽略文件、链接和部分敏感内容不展示。</p>
    </section>
  );
}
