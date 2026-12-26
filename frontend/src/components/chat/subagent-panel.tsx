import { useEffect, useState } from "react";
import {
  BanIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  ClockIcon,
  LoaderCircleIcon,
  NetworkIcon,
  SquareIcon,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { request } from "@/lib/api";
import { maskSecret, PASSWORD_MASK, splitSecrets } from "@/lib/secrets";
import { cn } from "@/lib/utils";

const states = {
  queued: { label: "排队中", icon: ClockIcon, color: "text-muted-foreground" },
  running: { label: "运行中", icon: LoaderCircleIcon, color: "text-primary" },
  completed: {
    label: "已完成",
    icon: CircleCheckIcon,
    color: "text-emerald-600 dark:text-emerald-400",
  },
  failed: { label: "失败", icon: CircleAlertIcon, color: "text-destructive" },
  cancelled: { label: "已取消", icon: BanIcon, color: "text-muted-foreground" },
};

interface Subagent {
  id: string;
  parent_session_id: string;
  name: string;
  task: string;
  status: keyof typeof states;
  started_at: number | null;
  finished_at: number | null;
  result: string | null;
  error: string | null;
  tokens?: number;
  requests?: number;
}

function active(agent: Subagent) {
  return agent.status === "queued" || agent.status === "running";
}

function display(text: string) {
  const masked = text.replace(
    /<pwd\s*>[\s\S]*?(?:<\/pwd\s*>|$)/gi,
    PASSWORD_MASK,
  );
  return splitSecrets(masked)
    .map((part) => (typeof part === "string" ? part : maskSecret(part.secret)))
    .join("");
}

function elapsed(agent: Subagent) {
  if (!agent.started_at || (!active(agent) && !agent.finished_at)) return null;
  const end = agent.finished_at ?? Date.now() / 1000;
  const seconds = Math.max(0, Math.floor(end - agent.started_at));
  return seconds < 60
    ? `${seconds}s`
    : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function AgentRow({
  agent,
  cancel,
}: {
  agent: Subagent;
  cancel: (id: string) => Promise<void>;
}) {
  const [stopping, setStopping] = useState(false);
  const [failed, setFailed] = useState(false);
  const { label, icon: Icon, color } = states[agent.status];
  const name = display(agent.name);

  async function stop() {
    setStopping(true);
    setFailed(false);
    try {
      await cancel(agent.id);
    } catch {
      setFailed(true);
    } finally {
      setStopping(false);
    }
  }

  return (
    <div className="relative border-t border-border/60 px-2">
      <details className="group/agent">
        <summary
          className={cn(
            "flex min-h-9 cursor-pointer list-none items-center gap-2 rounded-md hover:bg-muted/50",
            active(agent) && "pr-10",
          )}
        >
          <ChevronRightIcon className="size-3.5 shrink-0 transition-transform group-open/agent:rotate-90" />
          <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
          <span className="shrink-0 text-muted-foreground tabular-nums">
            {elapsed(agent)}
          </span>
          <span className={cn("flex shrink-0 items-center gap-1", color)}>
            <Icon
              className={cn(
                "size-3.5",
                agent.status === "running" && "motion-safe:animate-spin",
              )}
            />
            {label}
          </span>
        </summary>
        <div className="space-y-2 px-1 pb-3 leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
          <p className="font-medium">{name}</p>
          <p className="text-muted-foreground">
            只读 · 独立上下文{agent.requests ? ` · ${agent.requests} 次请求 · ${(agent.tokens ?? 0).toLocaleString()} tok` : ""}
          </p>
          <p className="text-muted-foreground">任务：{display(agent.task)}</p>
          {agent.result && <p>结果：{display(agent.result)}</p>}
          {agent.error && (
            <p className="text-destructive">错误：{display(agent.error)}</p>
          )}
        </div>
      </details>
      {active(agent) && (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="absolute top-0.5 right-2 hover:text-destructive"
          aria-label={`停止子代理 ${name}`}
          disabled={stopping}
          onClick={stop}
        >
          {stopping ? (
            <LoaderCircleIcon className="animate-spin" />
          ) : (
            <SquareIcon className="size-3" />
          )}
        </Button>
      )}
      {active(agent) && failed && (
        <p role="alert" className="pb-2 text-destructive">
          停止失败，请重试。
        </p>
      )}
    </div>
  );
}

export function SubagentList({
  agents,
  stale,
  cancel,
  retry,
}: {
  agents: Subagent[];
  stale: boolean;
  cancel: (id: string) => Promise<void>;
  retry: () => void;
}) {
  if (!agents.length) return null;
  const pending = agents.filter(active).length;
  const failed = agents.filter((agent) => agent.status === "failed").length;
  return (
    <section
      aria-label="子代理"
      className="w-full text-xs"
    >
      <details open className="group/agents rounded-xl border border-border bg-card">
        <summary className="flex min-h-9 cursor-pointer list-none items-center gap-2 rounded-xl px-3 hover:bg-muted/50">
          <NetworkIcon className="size-4 shrink-0" />
          <span className="font-medium">子代理</span>
          <span
            role="status"
            className="ml-auto flex items-center gap-2 text-muted-foreground tabular-nums"
          >
            {stale && <span className="text-destructive">同步失败</span>}
            {!!failed && (
              <span className="text-destructive">{failed} 失败</span>
            )}
            {!!pending && (
              <LoaderCircleIcon
                aria-label="有进行中的任务"
                className="size-3.5 motion-safe:animate-spin"
              />
            )}
            {agents.length - pending}/{agents.length} 已结束
          </span>
          <ChevronRightIcon className="size-3.5 shrink-0 transition-transform group-open/agents:rotate-90" />
        </summary>
        <div>
          {stale && (
            <Button variant="ghost" size="sm" type="button" onClick={retry}>
              重新同步
            </Button>
          )}
          {agents.map((agent) => (
            <AgentRow key={agent.id} agent={agent} cancel={cancel} />
          ))}
        </div>
      </details>
    </section>
  );
}

function SessionAgents({ sessionId }: { sessionId: string }) {
  const path = `/sessions/${encodeURIComponent(sessionId)}/subagents`;
  const [agents, setAgents] = useState<Subagent[] | null>(null);
  const [stale, setStale] = useState(false);
  const [revision, setRevision] = useState(0);
  const retry = () => setRevision((n) => n + 1);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    async function poll() {
      let delay = 5000;
      try {
        const response = await request<{ agents: Subagent[] }>(path, {
          signal,
          cache: "no-store",
        });
        if (signal.aborted) return;
        const items = response.agents.filter(
          (a) => a.parent_session_id === sessionId,
        );
        setAgents(items);
        setStale(false);
        if (items.some(active)) delay = 1500;
      } catch {
        if (!signal.aborted) setStale(true);
      } finally {
        if (!signal.aborted) timer = window.setTimeout(poll, delay);
      }
    }
    if (!document.hidden) void poll();
    document.addEventListener("visibilitychange", retry);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", retry);
    };
  }, [path, sessionId, revision]);

  async function cancel(id: string) {
    const response = await request<{ ok: boolean }>(
      `${path}/${encodeURIComponent(id)}/cancel`,
      {
        method: "POST",
      },
    );
    if (!response.ok) throw new Error("停止失败");
    retry();
  }

  if (!agents?.length) return <div className="text-xs text-muted-foreground" role="status">
    {stale ? <Button variant="outline" size="sm" onClick={retry}>同步失败，重试</Button> : agents ? '本会话还没有委派任务。' : '正在获取子代理…'}
  </div>;
  return (
    <SubagentList agents={agents} stale={stale} cancel={cancel} retry={retry} />
  );
}

export function SubagentPanel({ sessionId }: { sessionId: string }) {
  // Switching conversations must clear the previous list before even the first paint.
  return sessionId ? (
    <SessionAgents key={sessionId} sessionId={sessionId} />
  ) : null;
}
