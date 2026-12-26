import { Loader2Icon } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { McpWaitState } from "@/hooks/use-chat-socket";

export function McpWait({
  wait,
  onSkip,
}: {
  wait: McpWaitState | null;
  onSkip: () => void;
}) {
  if (!wait?.servers.length) return null;
  const names = wait.servers.join("、");
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2 text-xs text-muted-foreground">
      <Loader2Icon
        className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
        aria-hidden
      />
      <div
        role="status"
        title={names}
        className="min-w-0 flex-1 max-h-16 overflow-auto break-all"
      >
        正在等待 MCP 启动：{names}
      </div>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="h-7 shrink-0 text-xs"
        title="本轮不再等待这些服务，后台仍会继续连接"
        disabled={wait.skipping}
        onClick={onSkip}
      >
        {wait.skipping ? "正在跳过…" : "本轮跳过等待"}
      </Button>
    </div>
  );
}
