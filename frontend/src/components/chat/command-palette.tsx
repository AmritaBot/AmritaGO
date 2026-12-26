import { useEffect, useId, useRef, useState } from "react";
import { SearchIcon, type LucideIcon } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

export interface PaletteAction {
  id: string;
  group: string;
  title: string;
  detail?: string;
  keywords?: string;
  icon: LucideIcon;
  run: () => void;
}

export function CommandPalette({
  actions,
  onClose,
}: {
  actions: PaletteAction[];
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();
  const terms = query.trim().toLowerCase().split(/\s+/);
  const results = actions.filter((action) => {
    const text = [action.group, action.title, action.detail, action.keywords]
      .join(" ")
      .toLowerCase();
    return terms.every((term) => text.includes(term));
  });
  const current = Math.min(cursor, results.length - 1);
  useEffect(() => {
    list.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [current, query]);
  const execute = (action: PaletteAction) => {
    onClose();
    action.run();
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="top-[12dvh] max-h-[76dvh] w-[min(36rem,94vw)] max-w-none translate-y-0 gap-0 overflow-hidden p-0">
        <DialogTitle className="sr-only">命令面板</DialogTitle>
        <DialogDescription className="sr-only">
          按上下方向键选择，按回车执行，按 Esc 关闭。
        </DialogDescription>
        <div className="flex items-center gap-3 border-b px-4 pr-10">
          <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
          <input
            autoFocus
            role="combobox"
            aria-autocomplete="list"
            aria-label="搜索命令"
            aria-controls={listId}
            aria-expanded
            aria-activedescendant={
              current >= 0 ? `${listId}-${current}` : undefined
            }
            className="h-13 min-w-0 flex-1 bg-transparent text-sm outline-none"
            placeholder="搜索会话、工作区、模型或命令…"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setCursor(0);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || !results.length) return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                setCursor(
                  (current +
                    (event.key === "ArrowDown" ? 1 : -1) +
                    results.length) %
                    results.length,
                );
              } else if (event.key === "Enter" && !event.repeat) {
                event.preventDefault();
                execute(results[current]);
              }
            }}
          />
        </div>
        <div
          id={listId}
          ref={list}
          role="listbox"
          aria-label="命令结果"
          className="min-h-0 overflow-y-auto overscroll-contain p-1.5"
        >
          {results.map((item, index) => (
            <div key={item.id} role="presentation">
              {results[index - 1]?.group !== item.group && (
                <div className="px-2.5 pt-2 pb-1 text-xs font-medium text-muted-foreground">
                  {item.group}
                </div>
              )}
              <div
                id={`${listId}-${index}`}
                role="option"
                aria-selected={current === index}
                className={cn(
                  "flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2.5 text-sm",
                  current === index && "bg-accent text-accent-foreground",
                )}
                onPointerMove={(event) => {
                  if (event.pointerType === "mouse") setCursor(index);
                }}
                onClick={() => execute(item)}
              >
                <item.icon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">{item.title}</span>
                {item.detail && (
                  <span
                    title={item.detail}
                    className="max-w-[42%] truncate text-xs text-muted-foreground"
                  >
                    {item.detail}
                  </span>
                )}
              </div>
            </div>
          ))}
          {!results.length && (
            <div className="py-8 text-center text-sm text-muted-foreground">
              没有找到匹配项
            </div>
          )}
        </div>
        <div className="flex gap-5 border-t px-4 py-2 text-xs text-muted-foreground max-sm:hidden">
          <span>↑ ↓ 选择</span>
          <span>↵ 执行</span>
          <span>Esc 关闭</span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
