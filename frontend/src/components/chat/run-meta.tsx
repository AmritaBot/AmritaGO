/**
 * Run metadata strip below the composer.
 *
 * It answers, at a glance: what ran, how fast, what it cost, and how full the
 * context is. Every item is optional — a fresh session renders nothing rather
 * than placeholders.
 *
 * Kept to one line on purpose: the strip sits under the composer, and a second
 * line there reads as a second toolbar ("太长了" was the exact complaint).
 */

import { contextRatio } from "./usage-details";
import type { LiveUsage } from "@/hooks/use-chat-socket";
import type { TurnUsage } from "@/lib/api";

function compact(value: number): string {
  if (value < 1000) return String(value);
  if (value < 1_000_000)
    return `${(value / 1000).toFixed(value < 10_000 ? 2 : 1)}k`;
  return `${(value / 1_000_000).toFixed(2)}M`;
}

function money(usage: TurnUsage): string | null {
  if (usage.cost === null || usage.cost === undefined || usage.cost === 0)
    return null;
  const value =
    usage.cost < 0.01 ? usage.cost.toFixed(5) : usage.cost.toFixed(4);
  return `${value} ${usage.currency}`;
}

export function RunMeta({
  busy,
  live,
  last,
  contextMessages,
}: {
  busy: boolean;
  live: LiveUsage | null;
  last: TurnUsage | null;
  contextMessages?: number | null;
}) {
  const current = busy ? live : last;
  const messages =
    (busy ? live?.context_messages : null) ??
    contextMessages ??
    current?.context_messages;
  if (!current) return null;
  return (
    <span
      className="inline-flex items-center gap-2"
      title={messages == null ? undefined : `下一次请求会带 ${messages} 条消息`}
    >
      {current.context_percent != null && (
        <span>
          {contextRatio(current.context_percent, current.context_tokens)}
        </span>
      )}
      {!!current.total_tokens && (
        <span className="hidden lg:inline">
          {compact(current.total_tokens)} tok
        </span>
      )}
      {!busy && last && (
        <>
          {!!last.tokens_per_second && (
            <span
              className="hidden xl:inline"
              title="本轮端到端吞吐量，包含工具执行时间"
            >
              {last.tokens_per_second} tok/s
            </span>
          )}
          {money(last) && (
            <span className="hidden xl:inline">{money(last)}</span>
          )}
        </>
      )}
    </span>
  );
}
