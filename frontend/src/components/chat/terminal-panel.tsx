/** The local tab controls inspection; only an explicit activation redirects Agent calls. */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  EraserIcon,
  LoaderCircleIcon,
  PlusIcon,
  RefreshCwIcon,
  SquareTerminalIcon,
  Trash2Icon,
} from "lucide-react";
import { toast } from "sonner";

import { AnsiText } from "@/components/ui/ansi-text";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api, request, type AccessMode, type ShellSession } from "@/lib/api";
import { maskSecret, PASSWORD_MASK, splitSecrets } from "@/lib/secrets";
import { cn } from "@/lib/utils";

export function display(text: string) {
  const masked = text.replace(
    /<pwd\s*>[\s\S]*?(?:<\/pwd\s*>|$)/gi,
    PASSWORD_MASK,
  );
  return splitSecrets(masked)
    .map((part) => (typeof part === "string" ? part : maskSecret(part.secret)))
    .join("");
}

function NewTerminal({
  available,
  disabled,
  onCreate,
  onCancel,
}: {
  available: ShellSession["shell"][];
  disabled: boolean;
  onCreate: (kind: ShellSession["shell"], name: string) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState(available[0]);
  return (
    <form
      className="flex flex-wrap items-center gap-1.5 rounded-md bg-muted/60 p-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        if (!disabled && available.includes(kind)) onCreate(kind, name.trim());
      }}
      onKeyDown={(event) => {
        if (
          !disabled &&
          event.key === "Escape" &&
          !event.nativeEvent.isComposing
        )
          onCancel();
      }}
    >
      <select
        className="h-8 rounded-md border bg-background px-2"
        value={kind}
        aria-label="终端类型"
        disabled={disabled}
        onChange={(event) =>
          setKind(event.target.value as ShellSession["shell"])
        }
      >
        {available.map((item) => (
          <option key={item} value={item}>
            {item === "unix" ? "Unix" : "PowerShell"}
          </option>
        ))}
      </select>
      <input
        autoFocus
        aria-label="终端名称"
        maxLength={32}
        placeholder="终端名称（可选）"
        className="h-8 min-w-24 flex-1 rounded-md border bg-background px-2"
        disabled={disabled}
        value={name}
        onChange={(event) => setName(event.target.value)}
      />
      <Button
        disabled={disabled}
        type="button"
        size="sm"
        variant="ghost"
        onClick={onCancel}
      >
        取消
      </Button>
      <Button
        disabled={disabled || !available.includes(kind)}
        type="submit"
        size="sm"
      >
        创建
      </Button>
    </form>
  );
}

export function TerminalOutput({
  session,
  clearedAt,
}: {
  session: ShellSession;
  clearedAt?: number;
}) {
  const output = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const history = session.history.filter(
    (run) => clearedAt == null || run.at > clearedAt,
  );
  useLayoutEffect(() => {
    const node = output.current;
    if (node && stick.current) node.scrollTop = node.scrollHeight;
  }, [session.last?.at, session.running]);

  return (
    <div
      ref={output}
      onScroll={({ currentTarget: box }) => {
        stick.current =
          box.scrollHeight - box.scrollTop - box.clientHeight < 32;
      }}
      className="min-h-20 flex-1 overflow-auto overscroll-contain rounded-md bg-[#0d1117] px-3 py-2 font-mono text-[12px] leading-relaxed break-all text-[#c9d1d9]"
    >
      {history.map((run) => (
        <div key={run.at} className="mb-2 last:mb-0">
          <div className="flex items-baseline gap-2">
            <span className="text-[10px] text-slate-400">
              {run.source === "user" ? "我" : "Agent"}
            </span>
            <code className="min-w-0 flex-1 whitespace-pre-wrap text-sky-300">
              {session.shell === "pwsh" ? "PS> " : "$ "}
              {display(run.command)}
            </code>
            <span className="shrink-0 text-[10px] text-slate-400">
              {run.elapsed_ms} ms
            </span>
            <span
              className={cn(
                "shrink-0 text-[10px]",
                run.exit_code === 0 && !run.timed_out
                  ? "text-emerald-400"
                  : "text-rose-400",
              )}
            >
              {run.timed_out
                ? "超时"
                : run.exit_code === null
                  ? "中断"
                  : `exit ${run.exit_code}`}
            </span>
          </div>
          <pre className="whitespace-pre-wrap">
            <AnsiText text={display(run.output)} />
          </pre>
        </div>
      ))}
      {session.running ? (
        <span className="inline-flex items-center gap-1.5 text-sky-300">
          <LoaderCircleIcon className="size-3 animate-spin" />
          命令执行中…
        </span>
      ) : (
        !history.length && (
          <span className="text-slate-400">
            {clearedAt != null ? "已清屏" : "等待 Agent 执行命令"}
          </span>
        )
      )}
    </div>
  );
}

function CommandLine({
  terminal,
  reload,
}: {
  terminal: ShellSession;
  reload: () => Promise<void>;
}) {
  const [command, setCommand] = useState("");
  const [waiting, setWaiting] = useState(false);
  const [approval, setApproval] = useState<{
    token: string;
    cwd: string;
    command: string;
  }>();
  const base = `/sessions/${encodeURIComponent(terminal.session_id)}/shells/${encodeURIComponent(terminal.id)}`;
  async function submit(confirm?: typeof approval) {
    if (waiting || terminal.running) return;
    setWaiting(true);
    try {
      const init = {
        method: "POST",
        body: JSON.stringify({
          access: terminal.access_mode,
          ...(confirm ? { token: confirm.token } : { command }),
        }),
      };
      if (confirm) {
        await request(`${base}/execute`, init);
        setCommand("");
        await reload();
      } else {
        const preview = await request<{ token: string; cwd: string }>(
          `${base}/preview`,
          init,
        );
        setApproval({ ...preview, command });
      }
    } catch (error) {
      toast.error(String(error));
    } finally {
      setWaiting(false);
    }
  }
  return (
    <form
      className="flex items-center gap-2 pt-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        if (command.trim()) void submit();
      }}
    >
      <label className="flex flex-1 items-center gap-2 min-w-0 font-mono">
        <span className="text-muted-foreground">
          我 {terminal.shell === "pwsh" ? "PS>" : "$"}
        </span>
        <input
          aria-label="手动输入终端命令"
          className="min-w-0 flex-1 px-2 py-1.5 rounded border bg-background"
          value={command}
          onChange={(e) => setCommand(e.target.value)}
          disabled={waiting}
          placeholder="输入单行命令，回车后确认执行"
          maxLength={8192}
          autoComplete="off"
          spellCheck={false}
        />
      </label>
      <Button
        type="submit"
        size="sm"
        disabled={!command.trim() || waiting || terminal.running}
      >
        {waiting ? "处理中…" : "执行"}
      </Button>
      <ConfirmDialog
        open={!!approval}
        onOpenChange={(open) => {
          if (!open) setApproval(undefined);
        }}
        title={`确认执行 · ${display(terminal.name)}`}
        description={
          <>
            <p>
              {terminal.access_mode === "full"
                ? "完全权限 · 在主机执行"
                : "工作区沙箱"}{" "}
              · {display(approval?.cwd ?? "")}
            </p>
            <pre className="my-2 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-2 font-mono text-xs text-foreground">
              {approval?.command}
            </pre>
            <p>
              此终端的状态与 Agent 共享。确认后将执行上方原文，60 秒内有效。
            </p>
          </>
        }
        confirmLabel="确认执行"
        destructive={terminal.access_mode === "full"}
        onConfirm={() => {
          if (approval) void submit(approval);
        }}
      />
    </form>
  );
}

export function TerminalPanel({
  sessionId,
  accessMode,
  visible = true,
}: {
  sessionId: string;
  accessMode: AccessMode;
  visible?: boolean;
}) {
  const [sessions, setSessions] = useState<ShellSession[]>([]);
  const [available, setAvailable] = useState<ShellSession["shell"][]>([]);
  const selectionKey = `terminal-tab:${sessionId}:${accessMode}`;
  const [selected, setSelected] = useState<string | undefined>(() => {
    try {
      return sessionStorage.getItem(selectionKey) || undefined;
    } catch {
      return undefined;
    }
  });
  useEffect(() => {
    if (!selected) return;
    try {
      sessionStorage.setItem(selectionKey, selected);
    } catch {
      // Storage may be unavailable; tab switching stays local to this mount.
    }
  }, [selected, selectionKey]);
  const [creating, setCreating] = useState(false);
  const [closing, setClosing] = useState<ShellSession>();
  const [cleared, setCleared] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const revision = useRef(0);
  const tabs = useRef<HTMLElement>(null);
  const polling = useRef(false);
  const mutating = useRef(false);

  // A late poll must not undo activation, resurrect a closed shell or cross scopes.
  const reload = useCallback(async () => {
    const token = ++revision.current;
    polling.current = true;
    try {
      const data = await api.shellSessions(sessionId, accessMode);
      if (token !== revision.current) return;
      setSessions(
        data.sessions.filter(
          (item) =>
            item.session_id === sessionId && item.access_mode === accessMode,
        ),
      );
      setAvailable(
        data.available.filter(
          (kind): kind is ShellSession["shell"] =>
            kind === "pwsh" || kind === "unix",
        ),
      );
      setError("");
    } catch (cause) {
      if (token === revision.current) setError(String(cause));
    } finally {
      if (token === revision.current) {
        polling.current = false;
        setLoading(false);
      }
    }
  }, [sessionId, accessMode]);

  useEffect(() => {
    if (!visible || accessMode === "readonly") return;
    void reload();
    const timer = window.setInterval(() => {
      if (!document.hidden && !polling.current && !mutating.current)
        void reload();
    }, 2000);
    return () => {
      revision.current++;
      window.clearInterval(timer);
    };
  }, [accessMode, reload, visible]);

  async function mutate(action: () => Promise<void>) {
    if (mutating.current) return;
    mutating.current = true;
    setBusy(true);
    const token = ++revision.current;
    try {
      await action();
    } catch (cause) {
      toast.error(`终端操作失败：${String(cause)}`);
    } finally {
      if (token === revision.current) await reload();
      mutating.current = false;
      setBusy(false);
    }
  }

  const current =
    sessions.find((item) => item.id === selected) ??
    sessions.find((item) => item.active) ??
    sessions[0];
  useLayoutEffect(() => {
    tabs.current
      ?.querySelector('[role="tab"][aria-selected="true"]')
      ?.scrollIntoView({
        inline: "nearest",
        block: "nearest",
      });
  }, [current?.id]);

  if (accessMode === "readonly") {
    return (
      <p className="py-2 text-xs text-muted-foreground">
        只读模式下无法使用终端。
      </p>
    );
  }

  return (
    <section
      ref={tabs}
      className="flex h-full min-h-0 flex-col gap-1 overflow-auto text-xs"
      aria-label="当前会话终端"
    >
      <div className="flex items-center gap-1">
        <span className="mr-auto text-muted-foreground">
          {accessMode === "full" ? "完全权限" : "工作区内修改"}
        </span>
        <Button
          size="icon-sm"
          variant="ghost"
          disabled={busy || creating || !available.length}
          aria-label="新建终端"
          onClick={() => setCreating(true)}
        >
          <PlusIcon />
        </Button>
        <Button
          size="icon-sm"
          variant="ghost"
          disabled={busy}
          aria-label="刷新终端"
          onClick={() => void reload()}
        >
          <RefreshCwIcon />
        </Button>
        {current && (
          <>
            <Button
              size="icon-sm"
              variant="ghost"
              disabled={
                !current.last || cleared[current.id] === current.last.at
              }
              aria-label="清屏"
              title="仅清空当前视图，不重置终端状态"
              onClick={() =>
                setCleared((prev) => ({
                  ...prev,
                  [current.id]: current.last!.at,
                }))
              }
            >
              <EraserIcon />
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              disabled={busy}
              aria-label="关闭当前终端"
              onClick={() => setClosing(current)}
            >
              <Trash2Icon />
            </Button>
          </>
        )}
      </div>
      {creating && (
        <NewTerminal
          available={available}
          disabled={busy}
          onCancel={() => setCreating(false)}
          onCreate={(kind, name) =>
            void mutate(async () => {
              const created = await api.createShell(
                sessionId,
                accessMode,
                kind,
                name,
              );
              setSelected(created.id);
              setCreating(false);
            })
          }
        />
      )}
      {error && (
        <p role="alert" className="text-destructive">
          无法刷新终端：{error}
        </p>
      )}
      {current ? (
        <Tabs
          className="flex min-h-44 flex-1 flex-col"
          value={current.id}
          onValueChange={setSelected}
        >
          <TabsList
            aria-label="终端会话"
            className="flex h-auto justify-start gap-1 overflow-x-auto rounded-none bg-transparent p-0"
          >
            {sessions.map((item) => (
              <TabsTrigger
                key={item.id}
                value={item.id}
                className="flex-none rounded-none border-b-2 border-transparent px-2 py-1.5 text-xs transition-none data-[state=active]:border-primary data-[state=active]:bg-muted data-[state=active]:shadow-none"
                title={`${item.flavour || item.shell} · ${display(item.cwd)}`}
              >
                {item.running ? (
                  <LoaderCircleIcon
                    aria-label="运行中"
                    className="size-3.5 animate-spin"
                  />
                ) : (
                  <SquareTerminalIcon className="size-3.5" />
                )}
                <span className="max-w-36 truncate">{display(item.name)}</span>
                {item.active && (
                  <span
                    className="size-1.5 rounded-full bg-primary"
                    aria-label="Agent 当前终端"
                  />
                )}
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent
            className="flex min-h-0 flex-col"
            value={current.id}
            key={current.id}
          >
            <div className="flex min-h-9 items-center gap-2 text-[11px] text-muted-foreground">
              <span title={display(current.executable)} className="shrink-0">
                {current.flavour || current.shell} ·{" "}
                {current.running ? "运行中" : current.alive ? "就绪" : "未运行"}
              </span>
              <code
                className="min-w-0 flex-1 truncate"
                title={display(current.cwd)}
              >
                {display(current.cwd)}
              </code>
              {current.active ? (
                <span>Agent 使用中</span>
              ) : (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  className="h-7 text-xs"
                  title="后续同类型的 Agent 命令将在此终端执行"
                  onClick={() =>
                    void mutate(async () => {
                      await api.selectShell(sessionId, accessMode, current.id);
                    })
                  }
                >
                  设为活动终端
                </Button>
              )}
            </div>
            <TerminalOutput session={current} clearedAt={cleared[current.id]} />
            <CommandLine terminal={current} reload={reload} />
          </TabsContent>
        </Tabs>
      ) : (
        !error && (
          <p className="py-2 text-muted-foreground">
            {loading
              ? "加载中…"
              : !available.length
                ? "当前没有可用的 Shell。"
                : "尚无终端。点击 + 新建，或让 Agent 执行命令时自动创建。"}
          </p>
        )
      )}
      <ConfirmDialog
        open={!!closing}
        onOpenChange={(open) => {
          if (!open) setClosing(undefined);
        }}
        title={`关闭终端「${display(closing?.name ?? "")}」？`}
        description="将结束终端进程，清除变量、当前目录和命令记录。已写入的文件不会被删除。"
        confirmLabel="关闭终端"
        destructive
        onConfirm={() => {
          if (closing)
            void mutate(async () => {
              await api.resetShell(sessionId, closing.id);
            });
        }}
      />
    </section>
  );
}
