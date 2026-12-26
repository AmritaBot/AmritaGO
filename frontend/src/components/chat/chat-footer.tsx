import { RotateCcwIcon, SquareTerminalIcon } from "lucide-react";
import type {
  ConnectionState,
  LiveUsage,
  RunPlan,
} from "@/hooks/use-chat-socket";
import type { TodoList, TurnUsage } from "@/lib/api";
import { MockHint } from "./mock-help";
import { MOCK_WORKFLOW_TITLE } from "@/lib/mock-stream";
import { cn } from "@/lib/utils";
import { RunMeta } from "./run-meta";
import { panels, type Desk } from "./workbench";

export function ChatFooter({
  desk,
  connection,
  busy,
  plan,
  live,
  last,
  todos,
  contextMessages,
  onReload,
}: {
  desk: Desk;
  contextMessages: number | null;
  connection: ConnectionState;
  busy: boolean;
  plan: RunPlan | null;
  live: LiveUsage | null;
  last: TurnUsage | null;
  todos: TodoList | null;
  onReload: () => void;
}) {
  const button =
    "inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 hover:bg-muted hover:text-foreground aria-pressed:bg-muted aria-pressed:text-foreground";
  return (
    <div className="shrink-0 border-t border-border/60 px-2 py-1 text-[11px] text-muted-foreground">
      <div className="mx-auto flex w-full max-w-3xl items-center gap-1 overflow-x-auto whitespace-nowrap tabular-nums [scrollbar-width:none]">
        <button
          type="button"
          className={button}
          aria-pressed={desk.terminal}
          title="终端、输出与运行日志 (Ctrl + `)"
          onClick={() => desk.setTerminal((v) => !v)}
        >
          <SquareTerminalIcon className="size-3.5" />
          终端
        </button>
        {(["tasks", "changes", "agents", "context"] as const).map((id) => {
          const { label, icon: Icon } = panels[id];
          return (
            <button
              type="button"
              key={id}
              className={button}
              aria-pressed={desk.panel === id}
              onClick={() => desk.toggle(id)}
            >
              <Icon className="size-3.5" />
              {label}
              {id === "tasks" &&
                !!todos?.total &&
                `${todos.done}/${todos.total}`}
              {id === "context" && (
                <RunMeta
                  busy={busy}
                  live={live}
                  last={last}
                  contextMessages={contextMessages}
                />
              )}
            </button>
          );
        })}
        {plan?.workflowTitle === MOCK_WORKFLOW_TITLE && <MockHint side="top" />}
        <button
          className={cn(button, "ml-auto")}
          title="从磁盘重读历史并重连"
          aria-label="重新载入"
          onClick={onReload}
        >
          <span
            className={cn(
              "size-1.5 rounded-full",
              connection === "open" ? "bg-emerald-500" : "bg-amber-500",
            )}
          />
          {connection === "open"
            ? "已连接"
            : connection === "connecting"
              ? "连接中"
              : "正在重连"}
          <RotateCcwIcon className="size-3" />
        </button>
      </div>
    </div>
  );
}
