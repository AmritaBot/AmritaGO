import * as Popover from "@radix-ui/react-popover";
import { ChevronDownIcon, LoaderCircleIcon, SquareIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import type { InjectCapability, StopMode } from "@/lib/api";

interface TurnActions {
  inject?: InjectCapability | null;
  stopping?: boolean;
  count: number;
  onStop: (mode: StopMode) => void;
  onStopAndClear?: () => void;
}

export function stopActions({ inject, stopping, count, onStopAndClear }: TurnActions) {
  return {
    graceful: Boolean(inject?.graceful && !stopping),
    clear: count > 0 && Boolean(onStopAndClear),
  };
}

/** Separate from sending: none of these actions submit or discard the draft. */
export function TurnControls({ children, ...actions }: TurnActions & { children?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const { graceful, clear } = stopActions(actions);
  const { stopping, onStop, onStopAndClear, inject, count } = actions;
  const changeOpen = (next: boolean) => {
    setOpen(next);
    setConfirm(false);
  };
  const stop = (mode: StopMode) => {
    changeOpen(false);
    onStop(mode);
  };
  return (
    <div className="mb-1 flex items-center gap-2 px-1 text-xs text-muted-foreground">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {children ?? <><LoaderCircleIcon className="size-3.5 animate-spin" />{stopping ? "正在停止…" : "正在执行"}</>}
      </div>
      <div className="flex shrink-0 items-center rounded-lg border border-border bg-card">
        <Button variant="ghost" size="sm" className="h-7 gap-1.5 px-2 text-xs hover:text-destructive max-sm:h-9"
          title="立即停止当前回合，保留草稿和队列" onClick={() => stop("immediate")}>
          <SquareIcon className="size-3 fill-current" />立即停止
        </Button>
        {(graceful || clear) && (
          <Popover.Root open={open} onOpenChange={changeOpen}>
            <Popover.Trigger className="flex size-7 items-center justify-center rounded-r-lg border-l hover:bg-accent max-sm:size-9" aria-label="更多停止选项">
              <ChevronDownIcon className="size-3.5" />
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Content side="top" align="end" sideOffset={6} collisionPadding={10} aria-label="停止选项"
                className="z-50 w-64 max-w-[calc(100vw-20px)] rounded-xl border bg-popover p-1 text-xs text-popover-foreground shadow-lg">
                {confirm && clear ? (
                  <div className="p-2">
                    <p role="alert">立即停止本轮并清空 {count} 条待发送消息？此操作无法撤销，输入框草稿将保留。</p>
                    <div className="mt-3 flex justify-end gap-1">
                      <Button variant="ghost" size="sm" onClick={() => changeOpen(false)}>取消</Button>
                      <Button variant="destructive" size="sm" onClick={() => { changeOpen(false); onStopAndClear?.(); }}>停止并清空</Button>
                    </div>
                  </div>
                ) : (
                  <>
                    <button type="button" className="w-full rounded-lg p-2 text-left hover:bg-accent" onClick={() => stop("immediate")}>立即停止当前回合</button>
                    {graceful && (
                      <button type="button" className="w-full rounded-lg p-2 text-left hover:bg-accent" onClick={() => stop("graceful")}>
                        等待当前步骤完成后停止
                        <span className="mt-1 block text-muted-foreground">{inject?.boundary || "下一个安全点"}停止，保留队列</span>
                      </button>
                    )}
                    {clear && (
                      <button type="button" className="w-full rounded-lg p-2 text-left text-destructive hover:bg-accent" onClick={() => setConfirm(true)}>停止并清空队列（{count}）…</button>
                    )}
                  </>
                )}
              </Popover.Content>
            </Popover.Portal>
          </Popover.Root>
        )}
      </div>
    </div>
  );
}
