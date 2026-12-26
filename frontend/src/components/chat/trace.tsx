/** Preserve narration and event order, folding only adjacent related steps. */
import { useLayoutEffect, useRef, useState } from "react";
import {
  BanIcon,
  BrainIcon,
  CheckIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  CircleSlashIcon,
  CopyIcon,
  HelpCircleIcon,
  InfoIcon,
  Loader2Icon,
  TimerIcon,
} from "lucide-react";
import { toast } from "sonner";

import { Markdown } from "@/components/chat/markdown";
import { Button } from "@/components/ui/button";
import type { ChatMessage } from "@/hooks/use-chat-socket";
import type { RunningTool } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/utils";

import { useWorkbench } from "./workbench-context";
import {
  createToolFeed,
  elapsed,
  maskedToolText,
  STATUS,
  ToolDetail,
  type ToolCall,
  type ToolSnapshot,
} from "./tool-detail";

type Entry = ChatMessage["trace"][number];
type MetaEvent = ChatMessage["events"][number];

type Item =
  | { kind: "reasoning"; key: string; text: string }
  | { kind: "text"; key: string; text: string }
  | { kind: "tool"; key: string; call: ToolCall }
  | {
      kind: "notice";
      key: string;
      content: string;
      metadata: Record<string, unknown>;
    };

/** Is this event part of a tool call (rather than a step or a notice)? */
function toolNameOf(event: {
  metadata: Record<string, unknown>;
}): string | null {
  const kind = String(event.metadata.type ?? "");
  if (kind === "function_call" || kind === "tool_call") {
    return String(event.metadata.function_name ?? "") || "tool";
  }
  // Treat skill_call as a tool row only when it has its own tool_id; otherwise it is a notice.
  if (kind === "skill_call" && event.metadata.tool_id) {
    return String(event.metadata.skill_name ?? "") || "skill";
  }
  return null;
}

/** Human-readable arguments: `key=value` pairs rather than raw JSON. */
function describeArgs(event: MetaEvent): string | null {
  const raw = event.metadata.arguments;
  if (raw == null) return null;
  const text = typeof raw === "string" ? raw : JSON.stringify(raw);
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const pairs = Object.entries(parsed as Record<string, unknown>).map(
        ([key, value]) =>
          `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`,
      );
      if (pairs.length > 0) return pairs.join(", ");
    }
  } catch {
    // Not JSON (a bare command, say): the text itself is the description.
  }
  return text;
}

function foldCall(call: ToolCall, event: MetaEvent): ToolCall {
  const { outcome, duration_ms, arguments: input } = event.metadata;
  const done =
    event.metadata.is_done === true ||
    outcome === "done" ||
    outcome === "failed";
  const error = event.metadata.err == null ? null : String(event.metadata.err);
  const result = resultText(event.metadata.result);
  // Keep cancelled and timed-out calls from being relabeled as completed.
  const interrupted =
    outcome === "timeout" || outcome === "cancelled"
      ? outcome
      : call.status === "cancelled" || call.status === "timeout"
        ? call.status
        : null;
  return {
    ...call,
    finished: call.finished || done || interrupted != null,
    duration:
      typeof duration_ms === "number" &&
      Number.isFinite(duration_ms) &&
      duration_ms >= 0
        ? duration_ms
        : call.duration,
    input:
      call.input ??
      (input == null
        ? null
        : typeof input === "string"
          ? input
          : JSON.stringify(input)),
    error: call.error ?? error,
    result: result ?? call.result,
    args: call.args ?? describeArgs(event),
    status:
      interrupted ??
      (call.status === "failed" || outcome === "failed" || call.error || error
        ? "failed"
        : call.finished || done
          ? "done"
          : "running"),
  };
}

/** Notices that say a call was cut short, and which call they belong to. */
function interruptedStatus(
  metadata: Record<string, unknown>,
): ToolCall["status"] | null {
  const extra = String(metadata.extra_type ?? "");
  if (extra === "tool_cancelled") return "cancelled";
  if (extra === "tool_timeout") return "timeout";
  return null;
}

export function buildTrace(trace: Entry[], streaming: boolean): Item[] {
  const items: Item[] = [];
  const positions = new Map<string, number>();
  trace.forEach((entry, index) => {
    if (entry.kind === "reasoning") {
      if (!entry.text.trim()) return;
      items.push({ kind: "reasoning", key: `r-${index}`, text: entry.text });
      return;
    }
    if (entry.kind === "text") {
      if (!entry.text.trim()) return;
      // Neighbouring text steps of one utterance render as one block.
      const last = items.at(-1);
      if (last?.kind === "text") last.text += entry.text;
      else items.push({ kind: "text", key: `x-${index}`, text: entry.text });
      return;
    }
    const name = toolNameOf(entry);
    if (name === null) {
      // Match interruption notices to their tool rows and stop their spinner.
      const interrupted = interruptedStatus(entry.metadata);
      if (interrupted) {
        const target = String(entry.metadata.tool_id ?? "");
        const at = target ? positions.get(target) : undefined;
        const item = at === undefined ? undefined : items[at];
        if (item?.kind === "tool") {
          item.call.status = interrupted;
          item.call.finished = true;
        }
      }
      items.push({
        kind: "notice",
        key: `n-${index}`,
        content: entry.content,
        metadata: entry.metadata,
      });
      return;
    }
    const meta = entry.metadata;
    const id = String(meta.tool_id ?? "");
    const key = id || `t-${index}`;
    const at = positions.get(key);
    if (at === undefined) {
      positions.set(key, items.length);
      const seed: ToolCall = {
        key,
        name,
        status: "running",
        args: null,
        input: null,
        duration: null,
        result: null,
        error: null,
        finished: false,
      };
      items.push({ kind: "tool", key, call: foldCall(seed, entry) });
      return;
    }
    const item = items[at];
    if (item.kind === "tool") item.call = foldCall(item.call, entry);
  });

  if (!streaming) {
    // Mark leftover running tools as unknown when the turn ends.
    for (const item of items) {
      if (item.kind === "tool" && item.call.status === "running") {
        item.call.status = "unknown";
        item.call.error = item.call.error ?? "本轮结束时没有收到结果";
      }
    }
  }
  return items;
}

/** First line, short enough for a collapsed row. */
function snippet(text: string, limit = 90): string {
  const line = text.split("\n").find((item) => item.trim()) ?? "";
  const body = line.trim();
  return body.length > limit ? `${body.slice(0, limit)}…` : body;
}

function StatusIcon({ status }: { status: ToolCall["status"] }) {
  if (status === "running") {
    return (
      <Loader2Icon className="size-3.5 animate-spin text-muted-foreground" />
    );
  }
  if (status === "failed") {
    return <CircleAlertIcon className="size-3.5 text-destructive" />;
  }
  if (status === "cancelled") {
    return (
      <CircleSlashIcon className="size-3.5 text-amber-600 dark:text-amber-400" />
    );
  }
  if (status === "timeout") {
    return (
      <TimerIcon className="size-3.5 text-amber-600 dark:text-amber-400" />
    );
  }
  if (status === "unknown") {
    return <HelpCircleIcon className="size-3.5 text-muted-foreground" />;
  }
  return (
    <CheckIcon className="size-3.5 text-emerald-600 dark:text-emerald-400" />
  );
}

function Row({
  icon,
  label,
  open,
  onToggle,
  children,
  trailing,
}: {
  icon: React.ReactNode;
  label: React.ReactNode;
  open?: boolean;
  onToggle?: () => void;
  children?: React.ReactNode;
  trailing?: React.ReactNode;
}) {
  return (
    <div className="min-w-0">
      <div
        role={onToggle ? "button" : undefined}
        aria-expanded={onToggle ? open : undefined}
        tabIndex={onToggle ? 0 : undefined}
        onClick={onToggle}
        onKeyDown={(event) => {
          if (onToggle && (event.key === "Enter" || event.key === " ")) {
            event.preventDefault();
            onToggle();
          }
        }}
        className={cn(
          "flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-xs",
          onToggle && "cursor-pointer transition-colors hover:bg-muted/50",
        )}
      >
        <span className="shrink-0">{icon}</span>
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {trailing}
        {onToggle && (
          <ChevronDownIcon
            className={cn(
              "size-3 shrink-0 text-muted-foreground transition-transform",
              open && "rotate-180",
            )}
          />
        )}
      </div>
      {open && children}
    </div>
  );
}

/** How close to the bottom still counts as "reading the newest line". */
const FOLLOW_SLACK_PX = 24;

function ReasoningRow({
  text,
  duration,
  live,
}: {
  text: string;
  duration: string | null;
  /** Still being written: show it, so streaming is not a spinner with no text. */
  live: boolean;
}) {
  const [override, setOverride] = useState<boolean | null>(null);
  const open = override ?? live;
  const box = useRef<HTMLDivElement>(null);
  /**
   * Whether the box should keep its tail in view.
   *
   * Reasoning is written faster than it can be read, so the newest line is the
   * only interesting one — but only until the user scrolls up to read something
   * earlier. That is a deliberate act, so following stops there and resumes by
   * itself once they scroll back to the bottom.
   */
  const follow = useRef(true);

  useLayoutEffect(() => {
    const node = box.current;
    if (!node || !live || !follow.current) return;
    node.scrollTop = node.scrollHeight;
  }, [text, live, open]);

  const onScroll = () => {
    const node = box.current;
    if (!node) return;
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
    follow.current = distance <= FOLLOW_SLACK_PX;
  };

  return (
    <Row
      icon={<BrainIcon className="size-3.5 text-muted-foreground" />}
      open={open}
      onToggle={() => {
        // Reopening is a request to see the newest text, not the old position.
        follow.current = true;
        setOverride(!open);
      }}
      label={
        <span className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 font-medium">思考过程</span>
          {duration && (
            <span
              className="shrink-0 font-mono text-[11px] text-muted-foreground"
              title="本轮花在思考上的时间（浏览器侧计时）"
            >
              {duration}
            </span>
          )}
          {!open && (
            <span className="min-w-0 truncate text-xs text-muted-foreground">
              {snippet(text, 80)}
            </span>
          )}
        </span>
      }
    >
      <div
        ref={box}
        onScroll={onScroll}
        className="mt-1 ml-1.5 max-h-64 overflow-y-auto rounded-md border border-border bg-muted/30 px-2.5 py-2 text-[0.8rem] leading-6 whitespace-pre-wrap text-foreground/85"
      >
        {text}
      </div>
    </Row>
  );
}

function ToolRow({
  call,
  cancel,
  open,
}: {
  call: ToolCall;
  cancel?: () => void;
  open: () => void;
}) {
  return (
    <div className="flex min-w-0 items-center gap-1 text-xs">
      <button
        type="button"
        onClick={open}
        title="查看工具输入、输出和耗时"
        className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-1.5 text-left transition-colors hover:bg-muted/60"
      >
        <span className="shrink-0">
          <StatusIcon status={call.status} />
        </span>
        <code className="max-w-[42%] shrink-0 truncate font-mono text-[11px]">
          {call.name}
        </code>
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
          {call.args && snippet(maskedToolText(call.args), 100)}
        </span>
        {call.duration != null && (
          <span className="hidden shrink-0 tabular-nums text-muted-foreground sm:inline">
            {elapsed(call.duration)}
          </span>
        )}
        <span
          className={cn(
            "shrink-0",
            call.status === "failed"
              ? "text-destructive"
              : "text-muted-foreground",
          )}
        >
          {STATUS[call.status]}
        </span>
        <ChevronDownIcon className="size-3 shrink-0 -rotate-90 text-muted-foreground" />
      </button>
      {cancel && (
        <Button
          variant="ghost"
          size="sm"
          className="h-6 shrink-0 gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-destructive"
          title="仅取消这次工具调用，本轮继续"
          onClick={cancel}
        >
          <BanIcon className="size-3" />
          取消
        </Button>
      )}
    </div>
  );
}

/** A step boundary, a system notice, a skill trigger — anything but a tool. */
function NoticePill({
  content,
  metadata,
}: {
  content: string;
  metadata: Record<string, unknown>;
}) {
  const kind = String(metadata.type ?? "");
  const extra = String(metadata.extra_type ?? "");
  const label =
    kind === "skill_call"
      ? `技能 ${String(metadata.skill_name ?? "")}`
      : kind === "middle_message"
        ? "过程"
        : kind === "system" && extra === "tool_call_limit_extended"
          ? "预算"
          : kind === "system" && extra === "retry"
            ? "重试"
            : extra === "tool_cancelled"
              ? "取消"
              : extra === "tool_timeout"
                ? "超时"
                : kind === "system"
                  ? "系统"
                  : kind && kind.startsWith("step")
                    ? `步骤 ${String(metadata.extra_type ?? "")}`
                    : "事件";
  return (
    <div className="flex items-start gap-2 text-xs text-muted-foreground">
      <InfoIcon className="mt-0.5 size-3.5 shrink-0" />
      <span className="font-medium text-foreground">{label}</span>
      <span className="min-w-0 flex-1 truncate" title={content}>
        {content}
      </span>
    </div>
  );
}

/**
 * Context compaction, as the pair of states it actually has.
 *
 * The fold happens inside the first request, so `compaction_started` is what a
 * running turn shows and `compaction_finished` replaces it once the summary is
 * in the history — the user should be able to tell why earlier messages stopped
 * being sent verbatim.
 */
function CompactionNotice({
  content,
  metadata,
}: {
  content: string;
  metadata: Record<string, unknown>;
}) {
  const extra = String(metadata.extra_type ?? "");
  const done = extra === "compaction_finished";
  const skipped = extra === "compaction_skipped";
  // The summary text travels with the finished event so an older fold stays readable.
  const summary =
    typeof metadata.summary === "string" ? metadata.summary : null;
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const expandable = done && summary !== null && summary.trim().length > 0;
  const copy = async () => {
    if (summary === null || !(await copyText(summary))) {
      toast.error("复制失败，请手动选中后复制");
      return;
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className="min-w-0 text-xs text-muted-foreground">
      <div className="flex items-start gap-2">
        {done ? (
          <CheckIcon className="mt-0.5 size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
        ) : skipped ? (
          <InfoIcon className="mt-0.5 size-3.5 shrink-0" />
        ) : (
          <Loader2Icon className="mt-0.5 size-3.5 animate-spin" />
        )}
        <span className="shrink-0 font-medium text-foreground">
          {done ? (
            <>
              <span className="text-muted-foreground line-through decoration-muted-foreground/40">
                Compacting Conversations
              </span>{" "}
              <span aria-hidden>→</span> Compacted Conversations
            </>
          ) : skipped ? (
            "Compacting Conversations"
          ) : (
            "Compacting Conversations…"
          )}
        </span>
        {expandable ? (
          <button
            type="button"
            onClick={() => setOpen((prev) => !prev)}
            aria-expanded={open}
            title="查看这次压缩写了什么摘要"
            className="flex min-w-0 flex-1 items-center gap-1 rounded-sm text-left transition-colors hover:text-foreground"
          >
            <span className="min-w-0 flex-1 truncate">{content}</span>
            <ChevronDownIcon
              className={cn(
                "size-3 shrink-0 transition-transform",
                open && "rotate-180",
              )}
            />
          </button>
        ) : (
          <span className="min-w-0 flex-1 truncate" title={content}>
            {content}
          </span>
        )}
      </div>
      {open && summary !== null && (
        <div className="mt-1 ml-1.5 flex flex-col gap-0.5 rounded-md border border-border bg-muted/30 px-2 py-1.5">
          <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
            <span>摘要</span>
            <span>{summary.length} 字</span>
            <Button
              variant="ghost"
              size="sm"
              className="ml-auto h-6 gap-1 px-1.5 text-[11px]"
              onClick={copy}
            >
              <CopyIcon className="size-3" />
              {copied ? "已复制" : "复制"}
            </Button>
          </div>
          <pre className="max-h-72 overflow-auto rounded bg-background/70 px-2 py-1 font-mono text-[11px] leading-5 break-all whitespace-pre-wrap text-foreground">
            {summary}
          </pre>
        </div>
      )}
    </div>
  );
}

function thinkingLabel(ms?: number): string | null {
  if (!ms || ms < 200) return null;
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/**
 * The text of a recorded tool result.
 *
 * A result is a string or, since the backend learned about multimodal tools, a
 * list of content blocks. The blocks stay in the trace untouched; this is only
 * what the row prints, so an image reads as a marker instead of "[object]".
 */
function resultText(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (!Array.isArray(value))
    return value == null ? null : JSON.stringify(value);
  const parts: string[] = [];
  for (const block of value) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    if (block && typeof block === "object") {
      const text = (block as { text?: unknown }).text;
      if (typeof text === "string") {
        parts.push(text);
        continue;
      }
      const kind = (block as { type?: unknown }).type;
      parts.push(`[${typeof kind === "string" ? kind : "内容"}]`);
    }
  }
  return parts.join("\n") || null;
}

/** One entry of the folded execution block: a step row or a line of narration. */
export type ProcessItem =
  | { kind: "text"; key: string; text: string; live: boolean }
  | {
      kind: "step";
      key: string;
      item: Exclude<Item, { kind: "text" }>;
      /** Position in the turn's item list, so a step can tell if it is newest. */
      index: number;
    };

type Run =
  | {
      kind: "steps";
      key: string;
      items: Extract<ProcessItem, { kind: "step" }>[];
    }
  | (Extract<ProcessItem, { kind: "text" }> & { kind: "text" });

/** Group consecutive steps into one block; each text item is its own run. */
export function splitRuns(process: ProcessItem[]): Run[] {
  const runs: Run[] = [];
  for (const entry of process) {
    if (entry.kind === "text") {
      runs.push({ ...entry });
      continue;
    }
    const last = runs.at(-1);
    if (last?.kind === "steps") last.items.push(entry);
    else runs.push({ kind: "steps", key: `s-${entry.key}`, items: [entry] });
  }
  return runs;
}

/**
 * Split a turn into what happened while it ran and the answer it ended with.
 *
 * Text the model wrote *between* tool calls is process: it narrates what it is
 * doing ("tool_exchanges 只读 metadata，不受影响…"), and showing it after the
 * answer is the two-zone layout the user did not want. So everything up to and
 * including the last tool/step event goes inside the folded block, and only the
 * text after that event is the answer rendered below it. A turn that never
 * called a tool has no process block: its text is the answer, as before.
 */
export function splitProcess(
  items: Item[],
  streaming: boolean,
): { process: ProcessItem[]; answer: string | null } {
  const lastStep = items.reduce(
    (at, item, index) => (item.kind === "text" ? at : index),
    -1,
  );
  const process: ProcessItem[] = [];
  let answer: string | null = null;
  items.forEach((item, index) => {
    if (item.kind === "text") {
      if (index > lastStep) answer = item.text;
      else
        process.push({
          kind: "text",
          key: item.key,
          text: item.text,
          live: false,
        });
      return;
    }
    process.push({ kind: "step", key: item.key, item, index });
  });
  // Text after the last event may be narration for a later tool call; keep it in the block.
  if (streaming && answer !== null && lastStep >= 0) {
    process.push({ kind: "text", key: "x-live", text: answer, live: true });
    answer = null;
  }
  if (lastStep < 0) return { process: [], answer: answer };
  return { process, answer };
}

type StepRun = Extract<Run, { kind: "steps" }>;
const categories = new Map([
  ["file_read", "读取文件"],
  ["read_file", "读取文件"],
  ["file_search", "搜索文件"],
  ["file_list", "浏览目录"],
  ["file_write", "写入文件"],
  ["write_file", "写入文件"],
  ["unix_run", "执行命令"],
  ["pwsh_run", "执行命令"],
  ["shell", "执行命令"],
  ["spawn_agent", "委派子代理"],
  ["wait_agent", "等待子代理"],
  ["list_agents", "查看子代理"],
  ["send_message", "联系子代理"],
  ["todo_write", "更新任务"],
  ["todo_update", "更新任务"],
]);

function category(entry: StepRun["items"][number]) {
  const item = entry.item;
  if (item.kind === "tool")
    return categories.get(item.call.name) ?? item.call.name;
  return item.kind === "reasoning" ? "思考过程" : "执行记录";
}

/** Do not count file calls as unique files: a tool may read multiple ranges. */
export function groupSteps(runs: Run[]): Run[] {
  const groups: Run[] = [];
  for (const run of runs) {
    if (run.kind === "text") {
      groups.push(run);
      continue;
    }
    for (const entry of run.items) {
      const last = groups.at(-1);
      if (
        last?.kind === "steps" &&
        last.items[0].item.kind === entry.item.kind &&
        category(last.items[0]) === category(entry)
      ) {
        last.items.push(entry);
      } else
        groups.push({ kind: "steps", key: `g-${entry.key}`, items: [entry] });
    }
  }
  return groups;
}

function StepBlock({
  run,
  failed,
  renderStep,
}: {
  run: StepRun;
  failed: boolean;
  renderStep: (
    item: Exclude<Item, { kind: "text" }>,
    index: number,
  ) => React.ReactNode;
}) {
  const [override, setOverride] = useState<boolean | null>(null);
  const first = run.items[0];
  if (first.item.kind !== "tool") {
    return (
      <div className="mb-1 min-w-0">
        {run.items.map((entry) => renderStep(entry.item, entry.index))}
      </div>
    );
  }
  const calls = run.items.flatMap(({ item }) =>
    item.kind === "tool" ? [item.call] : [],
  );
  const running = calls.filter((call) => call.status === "running").length;
  const issues = calls.filter(
    (call) => call.status !== "running" && call.status !== "done",
  );
  const status =
    issues.find((call) => call.status === "failed")?.status ??
    issues[0]?.status ??
    (running ? "running" : "done");
  const expanded = override ?? (running > 0 || issues.length > 0 || failed);
  const preview = calls.length === 1 ? calls[0].args : null;
  return (
    <div className="mb-1 min-w-0">
      <button
        type="button"
        onClick={() => setOverride(!expanded)}
        aria-expanded={expanded}
        className="flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/50"
      >
        <span className="shrink-0">
          <StatusIcon status={status} />
        </span>
        <span className="max-w-[50%] truncate font-medium text-foreground">
          {category(first)}
        </span>
        {calls.length > 1 && (
          <span className="shrink-0 tabular-nums">{calls.length} 次</span>
        )}
        {running > 0 && <span className="shrink-0">{running} 项运行中</span>}
        {issues.length > 0 && (
          <span className="shrink-0 text-destructive">
            {issues.length === 1
              ? STATUS[issues[0].status]
              : `${issues.length} 项未完成`}
          </span>
        )}
        {!expanded && preview && (
          <span className="min-w-0 truncate font-mono text-[11px]">
            {snippet(maskedToolText(preview))}
          </span>
        )}
        <ChevronDownIcon
          className={cn(
            "size-3 shrink-0 transition-transform",
            !expanded && "-rotate-90",
          )}
        />
      </button>
      {expanded && (
        <div className="ml-3 border-l pl-2">
          {run.items.map((entry) => renderStep(entry.item, entry.index))}
        </div>
      )}
    </div>
  );
}

export function Trace({
  message,
  streaming,
  failed = false,
  runningTools,
  onCancelTool,
}: {
  message: ChatMessage;
  streaming: boolean;
  /** The turn ended in an error: the process block is a record of what ran before it. */
  failed?: boolean;
  /** Calls the server is executing right now, so the row can offer 取消. */
  runningTools?: Record<string, RunningTool>;
  onCancelTool?: (tool: RunningTool) => void;
}) {
  const trace: Entry[] =
    message.trace.length > 0
      ? message.trace
      : [
          ...(message.reasoning
            ? [{ kind: "reasoning" as const, text: message.reasoning }]
            : []),
          ...message.events.map((event) => ({
            kind: "event" as const,
            content: event.content,
            metadata: event.metadata,
          })),
        ];
  const items = buildTrace(trace, streaming);
  const { showDetail } = useWorkbench();
  const [feed] = useState(createToolFeed);
  const snapshots = new Map<string, ToolSnapshot>();
  for (const item of items) {
    if (item.kind !== "tool") continue;
    const call = item.call;
    const running =
      call.status === "running" ? runningTools?.[call.key] : undefined;
    const cancel =
      running && onCancelTool ? () => onCancelTool(running) : undefined;
    snapshots.set(call.key, { call, running, cancel });
  }
  useLayoutEffect(() => {
    feed.update(snapshots);
  }, [feed, snapshots]);
  useLayoutEffect(() => () => feed.update(new Map()), [feed]);
  if (items.length === 0) return null;

  const compactionSettled = message.events.some((event) => {
    const extra = String(event.metadata.extra_type ?? "");
    return extra === "compaction_finished" || extra === "compaction_skipped";
  });
  const duration = thinkingLabel(message.thinkingMs);
  const { process, answer } = splitProcess(items, streaming);

  const renderStep = (item: Exclude<Item, { kind: "text" }>, index: number) => {
    if (item.kind === "reasoning") {
      // Stream only the newest reasoning step; render earlier steps as history.
      const live = streaming && index === items.length - 1;
      return (
        <ReasoningRow
          key={item.key}
          text={item.text}
          duration={index === 0 ? duration : null}
          live={live}
        />
      );
    }
    if (item.kind === "tool") {
      const call = item.call;
      return (
        <ToolRow
          key={item.key}
          call={call}
          cancel={snapshots.get(call.key)?.cancel}
          open={() =>
            showDetail(
              "工具详情",
              <ToolDetail key={call.key} id={call.key} feed={feed} />,
            )
          }
        />
      );
    }
    const extra = String(item.metadata.extra_type ?? "");
    if (extra === "compaction_started" && compactionSettled) return null;
    return (
      <div key={item.key} className="px-1.5 py-1">
        {extra.startsWith("compaction_") ? (
          <CompactionNotice content={item.content} metadata={item.metadata} />
        ) : (
          <NoticePill content={item.content} metadata={item.metadata} />
        )}
      </div>
    );
  };

  // Narration between steps is content the user reads, so it stays at full
  // contrast outside the grey block; only the steps themselves fold away.
  const runs = groupSteps(splitRuns(process));

  return (
    <>
      {runs.map((run, index) =>
        run.kind === "steps" ? (
          <StepBlock
            key={run.key}
            run={run}
            // Only the segment the turn died in was interrupted; earlier ones
            // finished normally and should not be labelled as broken.
            failed={failed && index === runs.length - 1}
            renderStep={renderStep}
          />
        ) : (
          <Markdown
            key={run.key}
            content={run.text}
            streaming={run.live}
            className="mb-2 text-[0.95rem] leading-7 text-foreground"
          />
        ),
      )}
      {answer !== null && answer.trim() ? (
        <Markdown content={answer} streaming={streaming} />
      ) : null}
    </>
  );
}
