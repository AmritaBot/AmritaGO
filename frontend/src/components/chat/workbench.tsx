import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ArrowLeftIcon,
  ChartPieIcon,
  ChevronRightIcon,
  FileDiffIcon,
  ListTodoIcon,
  NetworkIcon,
  PinIcon,
  Settings2Icon,
  XIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  api,
  type RunningTool,
  type TodoList,
  type TurnUsage,
  type UsageTotals,
} from "@/lib/api";
import type { LiveUsage, RunPlan } from "@/hooks/use-chat-socket";
import { cn } from "@/lib/utils";
import { TodoPanel } from "./todo-panel";
import { SubagentPanel } from "./subagent-panel";
import { ChangesPanel } from "./changes-panel";
import { ContextDetails, TokenDetails } from "./usage-details";
import type { Panel } from "./workbench-context";

export const panels = {
  tasks: { label: "任务", icon: ListTodoIcon },
  changes: { label: "变更", icon: FileDiffIcon },
  agents: { label: "子代理", icon: NetworkIcon },
  context: { label: "上下文", icon: ChartPieIcon },
};
type Tab = keyof typeof panels;
const tabs = Object.keys(panels) as Tab[];
const key = "amrita:workbench";
function preferences(): { width?: number; pinned?: Tab } {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "{}") ?? {};
  } catch {
    return {};
  }
}
function clamp(width: number) {
  return Math.max(310, Math.min(780, width));
}

export function useDesk(disabled: boolean) {
  const host = useRef<HTMLDivElement>(null);
  const [prefs] = useState(preferences);
  const [width, setWidth] = useState(
    Number.isFinite(prefs.width) ? clamp(prefs.width!) : 372,
  );
  const [space, setSpace] = useState(0);
  const [pinned, setPinned] = useState(
    !!prefs.pinned && tabs.includes(prefs.pinned),
  );
  const [panel, setPanel] = useState<Panel | null>(
    pinned && !disabled ? prefs.pinned! : null,
  );
  const [detail, setDetail] = useState<{
    title: string;
    content: ReactNode;
  } | null>(null);
  const [terminal, setTerminal] = useState(false);
  const previous = useRef<Tab>(
    prefs.pinned && tabs.includes(prefs.pinned) ? prefs.pinned : "tasks",
  );
  const select = useCallback((tab: Tab) => {
    previous.current = tab;
    setPanel(tab);
    setDetail(null);
  }, []);
  const close = useCallback(() => {
    setPanel(null);
    setDetail(null);
    setPinned(false);
  }, []);
  const toggle = (tab: Tab) => (panel === tab ? close() : select(tab));
  const context = useMemo(
    () => ({
      showDetail(title: string, content: ReactNode) {
        setDetail({ title, content });
        setPanel("detail");
      },
    }),
    [],
  );
  useEffect(() => {
    const node = host.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) =>
      setSpace(entry.contentRect.width),
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (disabled) return;
    try {
      localStorage.setItem(
        key,
        JSON.stringify({ width, pinned: pinned ? previous.current : null }),
      );
    } catch {
      /* ephemeral preferences */
    }
  }, [width, pinned, panel, disabled]);
  useEffect(() => {
    const activate = (e: Event) => {
      const tab = (e as CustomEvent).detail;
      if (tab === "terminal" && !disabled) setTerminal(true);
      else if (tabs.includes(tab) && !disabled) select(tab);
    };
    const keyboard = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        document.querySelector(
          '[role="dialog"][data-state="open"], [role="menu"][data-state="open"], [data-radix-popper-content-wrapper]',
        )
      )
        return;
      if (!disabled && (e.metaKey || e.ctrlKey) && e.code === "Backquote") {
        e.preventDefault();
        setTerminal((v) => !v);
      } else if (panel && e.key === "Escape") {
        if (panel === "detail" && pinned) select(previous.current);
        else close();
      }
    };
    window.addEventListener("amrita:workbench", activate);
    window.addEventListener("keydown", keyboard);
    return () => {
      window.removeEventListener("amrita:workbench", activate);
      window.removeEventListener("keydown", keyboard);
    };
  }, [disabled, panel, pinned, close, select]);
  return {
    host,
    context,
    panel,
    select,
    toggle,
    close,
    previous,
    detail,
    terminal,
    setTerminal,
    pinned,
    setPinned,
    overlay: space < 840,
    width: Math.min(width, Math.max(310, space - 510)),
    resize: (n: number) => setWidth(clamp(n)),
  };
}
export type Desk = ReturnType<typeof useDesk>;

type Stats = {
  busy: boolean;
  plan: RunPlan | null;
  last: TurnUsage | null;
  live: LiveUsage | null;
  totals: UsageTotals | null;
  contextMessages: number | null;
  contextVersion: number;
  compact?: () => void;
  configure: () => void;
};
function UsagePanel({
  busy,
  plan,
  last,
  live,
  totals,
  contextMessages,
  contextVersion,
  compact,
  configure,
}: Stats) {
  const current = busy ? live : last;
  const [config, setConfig] = useState<Record<string, unknown>>({});
  useEffect(() => {
    let valid = true;
    api
      .getCoreConfig()
      .then(({ values }) => {
        if (valid) setConfig(values);
      })
      .catch(() => {});
    return () => {
      valid = false;
    };
  }, [contextVersion]);
  const policy = String(config["llm.context_strategy"] ?? "");
  const trigger = Number(config["llm.compaction_trigger_ratio"]);
  return (
    <div className="divide-y text-xs tabular-nums">
      <section className="pb-4">
        {current ? (
          <ContextDetails
            usage={current}
            messages={
              (busy ? live?.context_messages : null) ??
              contextMessages ??
              current.context_messages ??
              null
            }
            model={busy ? plan?.model : last?.model}
          />
        ) : (
          <p className="text-muted-foreground">
            完成模型请求后显示上下文用量。
          </p>
        )}
        <div className="mt-4 flex items-center justify-between gap-2">
          <button
            className="flex items-center gap-1.5 text-muted-foreground hover:text-foreground"
            onClick={configure}
          >
            <Settings2Icon className="size-3.5" />
            {policy === "slide"
              ? "滑动裁剪"
              : policy === "compact"
                ? "智能摘要"
                : policy === "none"
                  ? "不自动管理"
                  : "上下文设置"}
            {policy !== "none" &&
              trigger > 0 &&
              ` · ${Math.round(trigger * 100)}%`}
          </button>
          <Button
            variant="outline"
            size="sm"
            disabled={busy || !compact}
            onClick={compact}
          >
            立即压缩
          </Button>
        </div>
      </section>
      {current && (
        <section className="py-4">
          <TokenDetails
            title={busy ? "本轮实时用量" : "上轮用量"}
            usage={current}
          />
        </section>
      )}
      {totals && (
        <section className="py-4">
          <TokenDetails title="会话累计" usage={totals} />
        </section>
      )}
    </div>
  );
}

export function Activity({
  started,
  tools,
  waiting,
  todos,
  open,
}: {
  started?: number;
  tools: RunningTool[];
  waiting?: string;
  todos: TodoList | null;
  open: () => void;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const elapsed = started ? Math.max(0, Math.floor(now / 1000 - started)) : 0;
  return (
    <button
      type="button"
      onClick={open}
      className="flex min-w-0 items-center gap-2 text-xs hover:text-foreground"
      title="查看任务进度"
    >
      <span className="size-1.5 shrink-0 rounded-full bg-primary motion-safe:animate-pulse" />
      <span className="truncate">
        {waiting ||
          (tools.length > 1
            ? `${tools.length} 个工具运行中`
            : tools.length
              ? `正在执行 ${tools[0].tool}`
              : "正在生成")}
      </span>
      {!!todos?.total && (
        <span className="shrink-0 tabular-nums">
          {todos.done}/{todos.total}
        </span>
      )}
      {elapsed > 0 && (
        <span className="shrink-0 tabular-nums text-muted-foreground">
          {Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, "0")}
        </span>
      )}
      <ChevronRightIcon className="size-3 shrink-0" />
    </button>
  );
}

export function Inspector({
  desk: d,
  sessionId,
  todos,
  clear,
  tools,
  cancel,
  ...stats
}: Stats & {
  desk: Desk;
  sessionId: string;
  todos: TodoList | null;
  clear?: () => void;
  tools: RunningTool[];
  cancel?: (t: RunningTool) => void;
}) {
  const tab = d.panel;
  if (!tab) return null;
  return (
    <>
      {d.overlay && (
        <button
          type="button"
          aria-label="收起侧栏"
          onClick={d.close}
          className="absolute inset-0 z-20 bg-foreground/10"
        />
      )}
      <aside
        aria-label="会话工作台"
        className={cn(
          "relative flex min-h-0 shrink-0 flex-col border-l bg-background",
          d.overlay && "absolute inset-y-0 right-0 z-30 shadow-xl",
        )}
        style={{ width: d.overlay ? "min(100%, 390px)" : d.width }}
      >
        {!d.overlay && (
          <div
            role="separator"
            aria-label="调整详情宽度"
            aria-orientation="vertical"
            aria-valuenow={d.width}
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                e.preventDefault();
                d.resize(d.width + (e.key === "ArrowLeft" ? 24 : -24));
              }
            }}
            onPointerDown={(e) =>
              e.currentTarget.setPointerCapture(e.pointerId)
            }
            onPointerMove={(e) => {
              if (e.currentTarget.hasPointerCapture(e.pointerId))
                d.resize(
                  e.currentTarget.parentElement!.getBoundingClientRect().right -
                    e.clientX,
                );
            }}
            onDoubleClick={() => d.resize(372)}
            className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize touch-none hover:bg-primary/20 focus-visible:bg-primary/30"
          />
        )}
        <div className="flex min-h-11 items-center gap-0.5 border-b px-2 text-xs">
          {tab === "detail" ? (
            <>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="返回面板"
                onClick={() => d.select(d.previous.current)}
              >
                <ArrowLeftIcon />
              </Button>
              <strong className="truncate">{d.detail?.title}</strong>
            </>
          ) : (
            tabs.map((id) => (
              <button
                key={id}
                type="button"
                aria-pressed={tab === id}
                onClick={() => d.select(id)}
                className={cn(
                  "rounded-md px-2 py-1.5 whitespace-nowrap hover:bg-muted",
                  tab === id ? "bg-muted font-medium" : "text-muted-foreground",
                )}
              >
                {panels[id].label}
              </button>
            ))
          )}
          <Button
            size="icon-sm"
            variant="ghost"
            className="ml-auto"
            aria-pressed={d.pinned}
            title="切换会话时保留侧栏"
            aria-label="固定侧栏"
            onClick={() => d.setPinned(!d.pinned)}
          >
            <PinIcon
              className={cn(
                "size-3.5",
                d.pinned && "fill-current text-primary",
              )}
            />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="关闭侧栏"
            onClick={d.close}
          >
            <XIcon />
          </Button>
        </div>
        <div
          key={tab}
          className="min-h-0 flex-1 overflow-auto overscroll-contain p-4 [overflow-wrap:anywhere]"
        >
          {tab === "detail" && d.detail?.content}
          {tab === "changes" && (
            <ChangesPanel sessionId={sessionId} busy={stats.busy} />
          )}
          {tab === "context" && <UsagePanel {...stats} />}
          {tab === "agents" && <SubagentPanel sessionId={sessionId} />}
          {tab === "tasks" && (
            <div className="space-y-5 text-xs">
              <div className="flex items-center justify-between gap-3">
                <span className="font-medium">
                  {stats.plan?.workflowTitle ||
                    stats.last?.workflow ||
                    "任务进度"}
                </span>
                <span className="truncate text-muted-foreground">
                  {stats.plan?.model || stats.last?.model}
                </span>
              </div>
              {todos?.items.length ? (
                <TodoPanel todos={todos} onClear={clear} />
              ) : (
                <p className="border-y py-4 text-muted-foreground">
                  {stats.busy
                    ? "本轮还没有列出待办。"
                    : "暂无待办。Agent 创建计划后会在这里同步进度。"}
                </p>
              )}
              {tools.length > 0 && (
                <section>
                  <h3 className="mb-2 font-medium">
                    正在执行 · {tools.length}
                  </h3>
                  {tools.map((tool) => (
                    <div
                      className="flex items-center justify-between gap-2 border-b py-1"
                      key={tool.tool_id}
                    >
                      <span>{tool.tool}</span>
                      {cancel && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => cancel(tool)}
                        >
                          取消
                        </Button>
                      )}
                    </div>
                  ))}
                </section>
              )}
              <button
                className="flex w-full items-center gap-2 py-2 text-muted-foreground hover:text-foreground"
                onClick={() => d.select("agents")}
              >
                <NetworkIcon className="size-4" />
                查看子代理与委派结果
                <ChevronRightIcon className="ml-auto size-4" />
              </button>
            </div>
          )}
        </div>
      </aside>
    </>
  );
}
