import { useEffect, useState, useSyncExternalStore } from "react";
import { BanIcon, CopyIcon } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import type { RunningTool } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { maskSecret, PASSWORD_MASK, splitSecrets } from "@/lib/secrets";

export const STATUS = {
  running: "运行中",
  done: "已完成",
  failed: "失败",
  unknown: "未返回",
  cancelled: "已取消",
  timeout: "已超时",
};

export interface ToolCall {
  key: string;
  name: string;
  status: keyof typeof STATUS;
  args: string | null;
  input: string | null;
  result: string | null;
  error: string | null;
  duration: number | null;
  finished: boolean;
}

export interface ToolSnapshot {
  call: ToolCall;
  running?: RunningTool;
  cancel?: () => void;
}

/** A detail panel lives outside the message tree. Subscribe to this turn only:
 * the same provider tool ID can reappear in unrelated turns and sessions. */
export function createToolFeed() {
  let calls = new Map<string, ToolSnapshot>();
  const listeners = new Set<() => void>();
  return {
    read: (id: string) => calls.get(id),
    update(next: Map<string, ToolSnapshot>) {
      calls = next;
      listeners.forEach((notify) => notify());
    },
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
  };
}

export function maskedToolText(text: string) {
  return splitSecrets(
    text.replace(/<pwd\s*>[\s\S]*?(?:<\/pwd\s*>|$)/gi, PASSWORD_MASK),
  )
    .map((part) => (typeof part === "string" ? part : maskSecret(part.secret)))
    .join("");
}

export function elapsed(ms: number) {
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} 秒`;
}

function Stopwatch({ start }: { start: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <>{elapsed(Math.max(0, now - start * 1000))}</>;
}

function Payload({ label, value }: { label: string; value: string }) {
  const masked = maskedToolText(value);
  return (
    <section className="min-w-0 space-y-1">
      <div className="flex items-center justify-between gap-2">
        <h4 className="font-medium">{label}</h4>
        <Button
          size="sm"
          variant="ghost"
          className="h-7 text-xs"
          aria-label={`复制${label}原文`}
          onClick={async () => {
            if (await copyText(value)) toast.success(`已复制${label}原文`);
            else toast.error("复制失败，请手动复制");
          }}
        >
          <CopyIcon className="size-3" />
          {masked === value ? "复制" : "复制含敏感内容的原文"}
        </Button>
      </div>
      <pre className="max-h-[50vh] overflow-auto rounded-md bg-muted/60 p-3 font-mono text-xs leading-5 whitespace-pre-wrap break-all">
        {masked || "（空）"}
      </pre>
    </section>
  );
}

export function ToolDetail({
  id,
  feed,
}: {
  id: string;
  feed: ReturnType<typeof createToolFeed>;
}) {
  const get = () => feed.read(id);
  const snapshot = useSyncExternalStore(feed.subscribe, get, get);
  if (!snapshot)
    return (
      <p className="text-xs text-muted-foreground">这条工具记录已不可用。</p>
    );
  const { call, cancel, running } = snapshot;
  return (
    <div className="flex min-w-0 flex-col gap-4 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span
          className={
            call.status === "failed" ? "text-destructive" : "font-medium"
          }
        >
          {STATUS[call.status]}
        </span>
        <span className="tabular-nums text-muted-foreground">
          耗时{" "}
          {call.duration != null ? (
            elapsed(call.duration)
          ) : running ? (
            <Stopwatch start={running.started_at} />
          ) : (
            "未记录"
          )}
        </span>
        {cancel && (
          <Button
            className="ml-auto"
            variant="outline"
            size="sm"
            onClick={cancel}
          >
            <BanIcon />
            取消调用
          </Button>
        )}
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 break-all">
        <dt className="text-muted-foreground">工具</dt>
        <dd className="font-mono">{call.name}</dd>
        <dt className="text-muted-foreground">调用 ID</dt>
        <dd className="font-mono">{call.key}</dd>
        {running && (
          <>
            <dt className="text-muted-foreground">超时限制</dt>
            <dd>{running.timeout > 0 ? `${running.timeout} 秒` : "不限制"}</dd>
          </>
        )}
      </dl>
      {call.error && (
        <p className="whitespace-pre-wrap break-all text-destructive">
          {maskedToolText(call.error)}
        </p>
      )}
      {call.input != null && <Payload label="输入" value={call.input} />}
      {call.result != null ? (
        <Payload label="输出" value={call.result} />
      ) : (
        <p className="text-muted-foreground">
          {call.status === "running" ? "等待工具返回…" : "没有记录输出"}
        </p>
      )}
    </div>
  );
}
