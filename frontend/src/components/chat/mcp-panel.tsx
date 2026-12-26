import { useEffect, useState, useCallback, useRef } from "react";
import {
  Loader2Icon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
} from "lucide-react";
import { toast } from "sonner";
import {
  api,
  type Workspace,
  type MCPServer,
  type MCPServerInput,
} from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

type Draft = MCPServerInput & { id?: string };
export function MCPPanel({
  workspaces,
  activeWorkspace,
  onChanged,
}: {
  workspaces: Workspace[];
  activeWorkspace: string | null;
  onChanged: () => Promise<void>;
}) {
  const [servers, setServers] = useState<MCPServer[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [failure, setFailure] = useState("");
  const [remove, setRemove] = useState<MCPServer | null>(null);
  const generation = useRef(0);
  const waiting = servers.some((server) => server.connecting);
  const refresh = useCallback(async () => {
    const version = ++generation.current;
    try {
      const result = await api.listMcp();
      if (version === generation.current) {
        setServers(result.servers);
        setError("");
      }
    } catch (e) {
      if (version === generation.current) setError(String(e));
    } finally {
      if (version === generation.current) setLoading(false);
    }
  }, []);
  useEffect(() => {
    void refresh();
    return () => {
      generation.current++;
    };
  }, [refresh]);
  useEffect(() => {
    if (!waiting || busy || error) return;
    const timer = window.setTimeout(() => void refresh(), 1500);
    return () => window.clearTimeout(timer);
  }, [servers, waiting, busy, error, refresh]);
  const wasWaiting = useRef(false);
  useEffect(() => {
    if (wasWaiting.current && !waiting) void onChanged();
    wasWaiting.current = waiting;
  }, [waiting, onChanged]);
  const run = async (operation: () => Promise<unknown>, message: string) => {
    if (busy) return;
    setBusy(true);
    setFailure("");
    try {
      await operation();
      setDraft(null);
      setRemove(null);
      toast.success(message);
      await refresh();
      await onChanged();
    } catch (e) {
      const text = String(e).replace(/^Error:\s*/, "");
      if (draft || remove) setFailure(text);
      else toast.error(text);
    } finally {
      setBusy(false);
    }
  };
  const save = () => {
    if (!draft) return;
    const { id, scope, enabled } = draft;
    const payload = {
      scope,
      enabled,
      name: draft.name.trim(),
      transport: draft.transport.trim(),
      workspace: scope === "workspace" ? draft.workspace : null,
    };
    if (!payload.name || !payload.transport)
      return setFailure("请填写名称和传输地址");
    if (scope === "workspace" && !payload.workspace)
      return setFailure("请选择工作区");
    void run(
      () => (id ? api.updateMcp(id, payload) : api.saveMcp(payload)),
      "已保存 MCP 服务",
    );
  };
  const visible = servers.filter(
    (server) =>
      !filter ||
      (filter === "global"
        ? server.scope === "global"
        : server.workspace === filter),
  );
  const selectStyle =
    "h-9 max-w-full min-w-0 rounded-md border border-input bg-background px-2 text-sm";
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="筛选 MCP 服务"
          className={selectStyle}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        >
          <option value="">全部范围</option>
          <option value="global">仅全局</option>
          {workspaces.map((ws) => (
            <option key={ws.path} value={ws.path}>
              项目 · {ws.name}
            </option>
          ))}
        </select>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="刷新服务状态"
          disabled={busy}
          onClick={() => void refresh()}
        >
          <RefreshCwIcon />
        </Button>
        <Button
          size="sm"
          className="ml-auto"
          onClick={() => {
            setFailure("");
            setDraft({
              name: "",
              transport: "",
              scope: filter && filter !== "global" ? "workspace" : "global",
              workspace:
                filter && filter !== "global" ? filter : activeWorkspace,
              enabled: true,
            });
          }}
          disabled={busy}
        >
          <PlusIcon />
          添加服务
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive break-all">
          加载失败：{error}
        </p>
      )}
      {loading ? (
        <Loader2Icon className="mx-auto size-5 animate-spin" />
      ) : !visible.length && !error ? (
        <p className="border-y py-12 text-center text-sm text-muted-foreground">
          这个范围内没有 MCP 服务。
        </p>
      ) : null}
      <div className="divide-y">
        {visible.map((server) => {
          const label = !server.enabled
            ? "已停用"
            : server.connecting
              ? "连接中"
              : server.connected
                ? "已连接"
                : server.error
                  ? "连接失败"
                  : "未连接";
          return (
            <section key={server.id} className="flex flex-col gap-2 py-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <h3 className="break-all text-sm font-medium">
                    {server.name}
                  </h3>
                  <span
                    className={cn(
                      "flex items-center gap-1 text-xs text-muted-foreground",
                      server.connected && "text-primary",
                      server.enabled && server.error && "text-destructive",
                    )}
                  >
                    {server.connecting && (
                      <Loader2Icon className="size-3 animate-spin" />
                    )}
                    {label}
                  </span>
                </div>
                <div className="flex items-center gap-1">
                  <Switch
                    disabled={busy}
                    checked={server.enabled}
                    aria-label={`启用 ${server.name}`}
                    onCheckedChange={(enabled) =>
                      void run(
                        () => api.toggleMcp(server.id, enabled),
                        enabled ? "已启用" : "已停用",
                      )
                    }
                  />
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    title="重连"
                    aria-label={`重连 ${server.name}`}
                    disabled={busy || server.connecting || !server.enabled}
                    onClick={() =>
                      void run(() => api.reconnectMcp(server.id), "已请求重连")
                    }
                  >
                    <RefreshCwIcon />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    title="编辑"
                    aria-label={`编辑 ${server.name}`}
                    disabled={busy}
                    onClick={() => {
                      setFailure("");
                      setDraft({ ...server });
                    }}
                  >
                    <PencilIcon />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    title="删除"
                    aria-label={`删除 ${server.name}`}
                    disabled={busy}
                    onClick={() => {
                      setFailure("");
                      setRemove(server);
                    }}
                  >
                    <Trash2Icon />
                  </Button>
                </div>
              </div>
              <div className="break-all text-xs text-muted-foreground">
                {server.scope === "global"
                  ? "全局"
                  : `项目 · ${server.workspace}`}{" "}
                ·{" "}
                {server.transport.split("://").length > 1
                  ? server.transport.split("://")[0].toUpperCase()
                  : "本地脚本"}
              </div>
              {server.error && server.enabled && (
                <p className="break-all text-xs text-destructive">
                  {server.error}
                </p>
              )}
              {server.tools.length > 0 && (
                <details className="text-xs">
                  <summary className="cursor-pointer text-muted-foreground">
                    {server.tools.length} 个工具
                  </summary>
                  <div className="mt-2 flex flex-wrap gap-1">
                    {server.tools.map((name) => (
                      <code
                        key={name}
                        className="break-all rounded bg-muted px-2 py-1"
                      >
                        {name}
                      </code>
                    ))}
                  </div>
                </details>
              )}
            </section>
          );
        })}
      </div>
      <Dialog
        open={!!draft}
        onOpenChange={(v) => {
          if (!v && !busy) setDraft(null);
        }}
      >
        {draft && (
          <DialogContent className="max-h-[92dvh] w-[calc(100%-2rem)] overflow-y-auto">
            <DialogTitle>{draft.id ? "编辑" : "添加"} MCP 服务</DialogTitle>
            <DialogDescription>
              只连接可信的服务。标准输入输出模式会在本机启动进程。
            </DialogDescription>
            <form
              className="flex flex-col gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                save();
              }}
            >
              <Label htmlFor="mcp-name">服务名称</Label>
              <Input
                id="mcp-name"
                autoFocus
                value={draft.name}
                placeholder="filesystem"
                required
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
              />
              <Label htmlFor="mcp-transport">传输地址或本地脚本</Label>
              <Input
                id="mcp-transport"
                autoComplete="off"
                value={draft.transport}
                required
                placeholder="https://example.com/mcp"
                onChange={(e) =>
                  setDraft({ ...draft, transport: e.target.value })
                }
              />
              <p className="break-all text-xs text-muted-foreground">
                支持 HTTP、SSE 或本地命令，例如{" "}
                <code>{'stdio://["python","server.py"]'}</code>
              </p>
              <Label htmlFor="mcp-scope">可用范围</Label>
              <select
                id="mcp-scope"
                className={selectStyle}
                value={draft.scope}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    scope:
                      e.target.value === "workspace" ? "workspace" : "global",
                    workspace:
                      draft.workspace ||
                      activeWorkspace ||
                      workspaces[0]?.path ||
                      null,
                  })
                }
              >
                <option value="global">全局 · 所有项目</option>
                <option value="workspace">项目 · 指定工作区</option>
              </select>
              {draft.scope === "workspace" && (
                <select
                  aria-label="选择工作区"
                  className={selectStyle}
                  required
                  value={draft.workspace ?? ""}
                  onChange={(e) =>
                    setDraft({ ...draft, workspace: e.target.value })
                  }
                >
                  <option value="">请选择工作区</option>
                  {workspaces.map((ws) => (
                    <option key={ws.path} value={ws.path}>
                      {ws.name} · {ws.path}
                    </option>
                  ))}
                </select>
              )}
              <div className="flex justify-between">
                <Label htmlFor="mcp-enabled">启用服务</Label>
                <Switch
                  id="mcp-enabled"
                  checked={draft.enabled}
                  onCheckedChange={(enabled) => setDraft({ ...draft, enabled })}
                />
              </div>
              {failure && (
                <p role="alert" className="break-all text-xs text-destructive">
                  {failure}
                </p>
              )}
              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => setDraft(null)}
                >
                  取消
                </Button>
                <Button type="submit" disabled={busy}>
                  {draft.enabled ? "保存并连接" : "保存"}
                </Button>
              </div>
            </form>
          </DialogContent>
        )}
      </Dialog>
      <Dialog
        open={!!remove}
        onOpenChange={(v) => {
          if (!v && !busy) setRemove(null);
        }}
      >
        {remove && (
          <DialogContent className="w-[calc(100%-2rem)]">
            <DialogTitle>删除 MCP 服务？</DialogTitle>
            <DialogDescription className="break-all">
              将断开并移除「{remove.name}」及其工具。范围：
              {remove.workspace ?? "全局"}。
            </DialogDescription>
            {failure && (
              <p role="alert" className="text-sm text-destructive">
                {failure}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => setRemove(null)}
              >
                取消
              </Button>
              <Button
                variant="destructive"
                disabled={busy}
                onClick={() =>
                  void run(() => api.deleteMcp(remove.id), "已删除服务")
                }
              >
                删除
              </Button>
            </div>
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}
