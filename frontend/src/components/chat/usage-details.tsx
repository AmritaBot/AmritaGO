import type { ReactNode } from "react";
import type { LiveUsage } from "@/hooks/use-chat-socket";
import type { TurnUsage, UsageTotals } from "@/lib/api";
import { cn } from "@/lib/utils";

const format = new Intl.NumberFormat("en-US").format;
export function contextRatio(percent: number, used: number | null | undefined) {
  if (percent < 1 && used && used > 0) return "<1%";
  return `${Number(percent.toFixed(1))}%`;
}
type Usage = TurnUsage | LiveUsage | UsageTotals;

// Core normalizes both cache reads and writes into prompt_tokens.
export function cacheRate(usage: Usage): number | null {
  if (usage.cache_hit == null || usage.prompt_tokens <= 0) return null;
  return Math.min(
    100,
    Math.round((100 * usage.cache_hit) / usage.prompt_tokens),
  );
}

function Row({
  label,
  children,
  color,
}: {
  label: string;
  children: ReactNode;
  color?: string;
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      <dt className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
        {color && <span className={cn("size-2 rounded-sm", color)} />}
        {label}
      </dt>
      <dd className="min-w-0 text-right break-all">{children}</dd>
    </div>
  );
}

export function TokenDetails({
  title,
  usage,
}: {
  title: string;
  usage: Usage;
}) {
  const rate = cacheRate(usage);
  const read = usage.cache_hit ?? 0;
  const write = usage.cache_creation ?? 0;
  return (
    <>
      <div className="flex justify-between border-b pb-2.5 font-medium">
        <span>{title}</span>
        <span>{format(usage.total_tokens)} tok</span>
      </div>
      <dl className="mt-2.5 space-y-2">
        {rate !== null && <Row label="缓存命中">{rate}%</Row>}
        <Row label={read || write ? "未缓存输入" : "输入"}>
          {format(Math.max(0, usage.prompt_tokens - read - write))} tok
        </Row>
        {rate !== null && <Row label="缓存读取">{format(read)} tok</Row>}
        {write > 0 && <Row label="缓存写入">{format(write)} tok</Row>}
        <Row label="输出">{format(usage.completion_tokens)} tok</Row>
        {"reasoning_tokens" in usage && usage.reasoning_tokens != null && (
          <Row label="其中推理">{format(usage.reasoning_tokens)} tok</Row>
        )}
        <Row label="模型请求">{format(usage.requests)} 次</Row>
        {"last_ttft_ms" in usage && usage.last_ttft_ms != null && (
          <Row label="末次请求首字延迟">
            {format(Math.round(usage.last_ttft_ms))} ms
          </Row>
        )}
        {"last_output_tps" in usage && usage.last_output_tps != null && (
          <Row label="末次请求生成速度">
            {usage.last_output_tps_estimated ? "约 " : ""}
            {usage.last_output_tps.toFixed(1)} tok/s
          </Row>
        )}
        {"turns" in usage && (
          <Row label="会话轮数">{format(usage.turns)} 轮</Row>
        )}
        {"cost" in usage && !!usage.cost && (
          <Row label="费用">
            {Number(usage.cost.toPrecision(5))} {usage.currency}
          </Row>
        )}
      </dl>
    </>
  );
}

export function ContextDetails({
  usage,
  messages,
  model,
}: {
  usage: TurnUsage | LiveUsage;
  messages: number | null;
  model?: string | null;
}) {
  const {
    context_tokens: used,
    max_context: max,
    context_estimate: parts,
  } = usage;
  const percent = usage.context_percent;
  const rows = parts
    ? [
        { label: "系统提示词", value: parts.system, color: "bg-slate-400" },
        { label: "工具定义", value: parts.tools, color: "bg-violet-400" },
        { label: "对话消息", value: parts.messages, color: "bg-blue-500" },
      ]
    : [];
  return (
    <>
      <div className="flex items-center justify-between gap-2 font-medium">
        <span>上下文已用 {percent != null && contextRatio(percent, used)}</span>
        <span>
          {used != null && format(used)}
          {max ? ` / ${format(max)}` : " tok"}
        </span>
      </div>
      {percent != null && (
        <div className="my-3 h-1.5 overflow-hidden rounded-full bg-muted">
          <div
            className="flex h-full"
            style={{
              width: `${Math.min(100, Math.max(0, percent))}%`,
              minWidth: used ? 2 : 0,
            }}
          >
            {rows.length ? (
              rows.map((row) => (
                <div
                  key={row.label}
                  className={row.color}
                  style={{ flex: row.value }}
                />
              ))
            ) : (
              <div className="w-full bg-primary" />
            )}
          </div>
        </div>
      )}
      <dl className="mt-3 space-y-2">
        {rows.map((row) => (
          <Row key={row.label} label={row.label} color={row.color}>
            ≈ {format(row.value)} tok
          </Row>
        ))}
        {used != null && !!max && (
          <Row label="剩余空间">{format(Math.max(0, max - used))} tok</Row>
        )}
        {messages != null && (
          <Row label="下次请求消息">{format(messages)} 条</Row>
        )}
        {model && <Row label="模型">{model}</Row>}
      </dl>
      <p className="mt-3 border-t pt-2 text-[11px] text-muted-foreground">
        用量取自最近一次模型请求。{parts && "分项为估算值。"}
      </p>
    </>
  );
}
