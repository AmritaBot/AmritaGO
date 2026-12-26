import { useLayoutEffect, useRef, useState } from "react";
import { Maximize2Icon, Minimize2Icon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { ChatMessage } from "@/hooks/use-chat-socket";
import type { AccessMode } from "@/lib/api";
import { cn } from "@/lib/utils";
import { display, TerminalPanel } from "./terminal-panel";

export interface TerminalDockProps {
  sessionId: string;
  accessMode: AccessMode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  messages: readonly ChatMessage[];
  busy: boolean;
}

function Transcript({
  messages,
  log,
}: Pick<TerminalDockProps, "messages"> & { log: boolean }) {
  const viewport = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const rows: { label: string; text: string; error?: boolean }[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      if (log)
        rows.push({
          label: "我",
          text: `提交了消息${message.attachments?.length ? ` · ${message.attachments.length} 个附件` : ""}`,
        });
      continue;
    }
    const calls = new Set<string>();
    for (const entry of message.trace) {
      if (entry.kind !== "event") continue;
      const meta = entry.metadata;
      if (!log) {
        if (meta.result == null) continue;
        const text =
          typeof meta.result === "string"
            ? meta.result
            : JSON.stringify(meta.result, null, 2);
        rows.push({ label: String(meta.function_name || "工具"), text });
      } else if (meta.type === "function_call") {
        if (meta.tool_id) {
          const id = `${meta.tool_id}:${!!meta.is_done}`;
          if (calls.has(id)) continue;
          calls.add(id);
        }
        rows.push({
          label: "Agent",
          text: `${meta.is_done ? "完成" : "调用"} ${meta.function_name || "工具"}`,
        });
      } else if (entry.content)
        rows.push({
          label: "系统",
          text: entry.content,
          error: meta.type === "error",
        });
    }
    if (log && message.error)
      rows.push({ label: "错误", text: message.error, error: true });
    else if (log && message.usage)
      rows.push({
        label: "Agent",
        text: `回合结束 · ${message.usage.requests} 次请求 · ${message.usage.total_tokens} tokens`,
      });
  }
  useLayoutEffect(() => {
    const box = viewport.current;
    if (box && follow.current) box.scrollTop = box.scrollHeight;
  }, [rows.length]);
  return (
    <div
      ref={viewport}
      onScroll={({ currentTarget: box }) => {
        follow.current =
          box.scrollHeight - box.scrollTop - box.clientHeight < 32;
      }}
      className="h-full overflow-auto overscroll-contain px-3 py-1 text-xs"
    >
      {!rows.length && (
        <p className="py-4 text-muted-foreground">
          {log ? "暂无运行事件" : "工具调用完成后，已记录的结果会显示在这里。"}
        </p>
      )}
      {rows.map((row, i) => (
        <div
          key={i}
          className="flex items-baseline gap-3 border-b border-border/50 py-1.5"
        >
          <span className="w-24 shrink-0 truncate text-muted-foreground">
            {display(row.label)}
          </span>
          <pre
            className={cn(
              "min-w-0 whitespace-pre-wrap break-all font-mono",
              row.error && "text-destructive",
            )}
          >
            {display(row.text)}
          </pre>
        </div>
      ))}
    </div>
  );
}

export function TerminalDock({
  sessionId,
  accessMode,
  open,
  onOpenChange,
  messages,
  busy,
}: TerminalDockProps) {
  const panel = useRef<HTMLElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [tab, setTab] = useState("shell");
  const [height, setHeight] = useState(320);
  const drag = useRef<number | null>(null);
  function resize(next: number) {
    setHeight(
      Math.max(
        240,
        Math.min(
          next,
          Math.max(
            240,
            (panel.current?.parentElement?.clientHeight ?? window.innerHeight) *
              0.7,
          ),
        ),
      ),
    );
  }
  if (!open) return null;
  return (
    <section
      ref={panel}
      aria-label="终端工作区"
      className={cn(
        "flex min-w-0 flex-col border-t bg-background",
        expanded ? "absolute inset-0 z-20" : "relative shrink-0 max-h-[70%]",
      )}
      style={expanded ? undefined : { height }}
    >
      {!expanded && (
        <div
          role="separator"
          aria-label="调整终端高度"
          aria-orientation="horizontal"
          aria-valuenow={Math.round(height)}
          aria-valuemin={240}
          aria-valuemax={Math.max(240, window.innerHeight)}
          tabIndex={0}
          className="absolute inset-x-0 -top-1 z-10 h-2 touch-none cursor-row-resize select-none hover:bg-primary/20 focus-visible:bg-primary/30"
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = panel.current!.getBoundingClientRect().bottom;
          }}
          onPointerMove={(e) => {
            if (
              drag.current !== null &&
              e.currentTarget.hasPointerCapture(e.pointerId)
            )
              resize(drag.current - e.clientY);
          }}
          onLostPointerCapture={() => {
            drag.current = null;
          }}
          onDoubleClick={() => setHeight(320)}
          onKeyDown={(e) => {
            if (e.key === "ArrowUp" || e.key === "ArrowDown") {
              e.preventDefault();
              resize(height + (e.key === "ArrowUp" ? 24 : -24));
            }
          }}
        />
      )}
      <Tabs
        value={tab}
        onValueChange={setTab}
        className="flex min-h-0 flex-1 flex-col"
      >
        <div className="flex shrink-0 items-center gap-1 border-b px-2">
          <TabsList
            aria-label="终端工作区视图"
            className="mr-auto h-9 rounded-none bg-transparent p-0"
          >
            {[
              ["shell", "终端"],
              ["output", "输出"],
              ["log", "运行日志"],
            ].map(([id, label]) => (
              <TabsTrigger
                key={id}
                value={id}
                className="h-full rounded-none border-b-2 border-transparent px-2 text-xs data-[state=active]:border-primary data-[state=active]:shadow-none"
              >
                {label}
              </TabsTrigger>
            ))}
          </TabsList>
          {busy && (
            <span className="hidden text-xs text-muted-foreground sm:block">
              Agent 运行中
            </span>
          )}
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={expanded ? "还原终端" : "最大化终端"}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? <Minimize2Icon /> : <Maximize2Icon />}
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="收起终端工作区"
            title="收起面板，不结束终端进程"
            onClick={() => {
              setExpanded(false);
              onOpenChange(false);
            }}
          >
            <XIcon />
          </Button>
        </div>
        <TabsContent
          value="shell"
          forceMount
          className="min-h-0 px-3 pb-2 data-[state=inactive]:hidden"
        >
          <TerminalPanel
            key={`${sessionId}:${accessMode}`}
            sessionId={sessionId}
            accessMode={accessMode}
            visible={tab === "shell"}
          />
        </TabsContent>
        {tab !== "shell" && (
          <TabsContent value={tab} className="min-h-0">
            <Transcript
              key={`${sessionId}:${tab}`}
              messages={messages}
              log={tab === "log"}
            />
          </TabsContent>
        )}
      </Tabs>
    </section>
  );
}
