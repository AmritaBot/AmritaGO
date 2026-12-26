import * as Popover from "@radix-ui/react-popover";
import { FileTextIcon, MessageSquareIcon } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { api, type MentionCandidate, type PromptAttachment, type Reference } from "@/lib/api";
import { mentionAt, referenceFor, referenceKey, safeLabel, type MentionKind } from "@/lib/mentions";
import { cn } from "@/lib/utils";

const filters = { all: "全部", file: "文件", session: "会话" } as const;

export function useMentionMenu(
  sessionId: string | undefined,
  workspace: string | null,
  input: React.RefObject<HTMLTextAreaElement | null>,
  value: string,
  onChange: (text: string) => void,
  attachments: PromptAttachment[],
  onReference?: (item: Reference) => void,
) {
  const listId = useId();
  const [caret, setCaret] = useState<number | null>(null);
  const [index, setIndex] = useState(0);
  const [result, setResult] = useState<{
    key: string;
    items: MentionCandidate[];
    has_more?: boolean;
    error?: string;
  }>();
  const query = sessionId && onReference && caret !== null && caret <= value.length ? mentionAt(value, caret) : null;
  const kind = query?.kind ?? "all";
  const q = query?.q;
  const limit = attachments.filter((item) => item.kind === "file" || item.kind === "session").length >= 8;
  const warning = limit ? "每条消息最多引用 8 项" : query?.invalidRange ? "行号范围无效，请使用 :12 或 :12-24" : "";
  const key = JSON.stringify([sessionId, workspace, kind, q]);
  const current = result?.key === key ? result : null;
  const items = warning ? [] : current?.items ?? [];
  const selected = Math.min(index, items.length - 1);
  const option = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    setIndex(0);
    setResult(undefined);
    if (q == null || !sessionId || warning) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      api.mentions(sessionId, q, kind, controller.signal).then((data) => {
        if (!controller.signal.aborted) setResult({ ...data, key });
      }).catch((error) => {
        if (!controller.signal.aborted) setResult({ key, items: [], error: String(error).replace(/^Error: /, "") });
      });
    }, 140);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [key, q, kind, sessionId, warning]);
  useEffect(() => { option.current?.scrollIntoView({ block: "nearest" }); }, [selected, current]);

  function replaceQuery(text: string) {
    if (!query) return;
    const next = query.start + text.length;
    onChange(value.slice(0, query.start) + text + value.slice(query.end));
    setCaret(text ? next : null);
    requestAnimationFrame(() => {
      input.current?.focus({ preventScroll: true });
      input.current?.setSelectionRange(next, next);
    });
  }
  function pick(item: MentionCandidate) {
    if (!query || !onReference || warning) return;
    const ref = referenceFor(item, query);
    if (!attachments.some((prev) => referenceKey(prev) === referenceKey(ref))) onReference(ref);
    replaceQuery("");
  }
  function onKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (!query || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return false;
    if (event.key === "Escape") setCaret(null);
    else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (items.length) setIndex((selected + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length);
    } else if (event.key === "Enter" || (event.key === "Tab" && items.length)) {
      if (items[selected]) pick(items[selected]);
    } else return false;
    event.preventDefault();
    return true;
  }
  const update = (node: HTMLTextAreaElement) => setCaret(node.selectionStart === node.selectionEnd ? node.selectionStart : null);
  const aria = {
    "aria-autocomplete": "list" as const,
    "aria-controls": query ? listId : undefined,
    "aria-activedescendant": selected >= 0 ? `${listId}-${selected}` : undefined,
    onSelect: (event: React.SyntheticEvent<HTMLTextAreaElement>) => update(event.currentTarget),
    onCompositionStart: () => setCaret(null),
    onCompositionEnd: (event: React.CompositionEvent<HTMLTextAreaElement>) => update(event.currentTarget),
  };

  const menu = query && input.current && (
    <Popover.Root open onOpenChange={(open) => { if (!open) setCaret(null); }}>
      <Popover.Anchor virtualRef={{ current: input.current }} />
      <Popover.Portal>
        <Popover.Content
          aria-label="引用文件或会话"
          side="top" align="start" collisionPadding={8} sideOffset={6} hideWhenDetached
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => event.preventDefault()}
          onInteractOutside={(event) => { if (event.target === input.current) event.preventDefault(); }}
          onMouseDown={(event) => event.preventDefault()}
          className="z-50 flex max-h-[min(22rem,var(--radix-popover-content-available-height))] w-[min(32rem,calc(100vw-16px))] flex-col overflow-hidden rounded-xl border bg-popover text-sm text-popover-foreground shadow-lg"
        >
          <div className="flex items-center gap-1 border-b p-1.5 text-xs">
            {(Object.keys(filters) as MentionKind[]).map((filter) => (
              <button key={filter} type="button" aria-pressed={kind === filter}
                className="rounded-md px-2.5 py-1.5 hover:bg-muted aria-pressed:bg-accent"
                onClick={() => replaceQuery(`@${filter === "all" ? "" : filter + ":"}${q ?? ""}`)}>
                {filters[filter]}
              </button>
            ))}
            <span className="ml-auto mr-2 text-[11px] text-muted-foreground max-sm:hidden">↑↓ 选择 · Tab / Enter 引用 · Esc 退出</span>
          </div>
          <div role="listbox" id={listId} aria-label="引用候选" className="min-h-0 overflow-y-auto overscroll-contain p-1">
            {!items.length && <p role="status" className="px-3 py-4 text-xs text-muted-foreground">
              {warning || current?.error || (current ? "未找到匹配项" : "正在搜索…")}
            </p>}
            {items.map((item, i) => {
              const Icon = item.kind === "file" ? FileTextIcon : MessageSquareIcon;
              const detail = item.kind === "file" ? safeLabel(item.path) : `会话 · ${item.sessionId.slice(0, 8)}`;
              return <button key={item.kind === "file" ? item.path : item.sessionId} role="option" type="button"
                id={`${listId}-${i}`} ref={i === selected ? option : undefined} aria-selected={selected === i}
                onPointerMove={() => setIndex(i)} onClick={() => pick(item)} title={detail}
                className={cn("flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left", selected === i && "bg-accent text-accent-foreground")}>
                <Icon className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{safeLabel(item.name)}</span>
                  <span className="block truncate text-[11px] text-muted-foreground">{detail}</span>
                </span>
                {item.kind === "file" && <span className="text-xs text-muted-foreground">{query.startLine ? `L${query.startLine}${query.endLine ? `–${query.endLine}` : ""}` : `${Math.ceil(item.size / 1024)} KB`}</span>}
              </button>;
            })}
            {current?.has_more && <p className="p-2 text-center text-xs text-muted-foreground">继续输入以缩小范围</p>}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
  return { menu, aria, onKeyDown, update };
}
