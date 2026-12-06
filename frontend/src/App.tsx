import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  MonitorIcon,
  MoonIcon,
  PanelLeftIcon,
  PencilIcon,
  SunIcon,
} from "lucide-react";
import { toast } from "sonner";

import { ChatView } from "@/components/chat/chat-view";
import { SessionSidebar } from "@/components/chat/session-sidebar";
import { SettingsDialog } from "@/components/chat/settings-dialog";
import type { SettingsTab } from "@/components/chat/settings-dialog";
import { Button } from "@/components/ui/button";
import { GithubIcon } from "@/components/ui/github-icon";
import { PromptDialog } from "@/components/ui/prompt-dialog";
import { useTheme } from "@/hooks/use-theme";
import type { ChatMessage } from "@/hooks/use-chat-socket";
import {
  api,
  type AgentPreset,
  type ModelOption,
  type SessionMeta,
  type Workspace,
} from "@/lib/api";
import { APP_VERSION, loadAppVersion } from "@/lib/version";
import { cn } from "@/lib/utils";

const THEME_LABEL = {
  light: "浅色",
  dark: "深色",
  system: "跟随系统",
} as const;

const THEME_ICON = {
  light: SunIcon,
  dark: MoonIcon,
  system: MonitorIcon,
} as const;

export default function App() {
  const { theme, cycle } = useTheme();
  const ThemeIcon = THEME_ICON[theme];
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [archived, setArchived] = useState<SessionMeta[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("providers");
  // Bumped when the settings page closes so children re-read what they cached.
  const [contextVersion, setContextVersion] = useState(0);
  const [booting, setBooting] = useState(true);
  const [appVersion, setAppVersion] = useState(APP_VERSION);
  // The header title is editable in place; the sidebar row edits itself.
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const renameCancelled = useRef(false);

  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [activeWorkspace, setActiveWorkspace] = useState<string | null>(null);
  const [addWorkspaceOpen, setAddWorkspaceOpen] = useState(false);
  const [agents, setAgents] = useState<AgentPreset[]>([]);
  const [activeAgent, setActiveAgent] = useState("standard");
  const [models, setModels] = useState<ModelOption[]>([]);
  const [activeModel, setActiveModel] = useState<string | null>(null);
  // Track live sessions separately so stale rows retain their running indicator.
  const [runningIds, setRunningIds] = useState<string[]>([]);

  const markRunning = useCallback((id: string, value: boolean) => {
    setRunningIds((prev) => {
      const has = prev.includes(id);
      if (value === has) return prev;
      return value ? [...prev, id] : prev.filter((item) => item !== id);
    });
  }, []);

  const refreshSessions = async () => {
    const [live, stored] = await Promise.all([
      api.listSessions(),
      api.listSessions(true),
    ]);
    setSessions(live.sessions);
    setArchived(stored.sessions.filter((session) => session.archived));
    // Restore running indicators from the server after reloads.
    setRunningIds(
      live.sessions.filter((session) => session.running).map((s) => s.id),
    );
    return live.sessions;
  };

  const refreshContext = async () => {
    const [workspaceList, agentList, providerList] = await Promise.all([
      api.listWorkspaces(),
      api.listAgents(),
      api.listProviders(),
    ]);
    setWorkspaces(workspaceList.workspaces);
    setActiveWorkspace(
      workspaceList.active ?? workspaceList.workspaces[0]?.path ?? null,
    );
    // Add the built-in fallback only when the agent list omits it.
    setAgents(
      agentList.agents.some((agent) => agent.name === agentList.builtin.name)
        ? agentList.agents
        : [agentList.builtin, ...agentList.agents],
    );
    setActiveAgent(agentList.active ?? "standard");
    setModels(providerList.models);
    setActiveModel(providerList.active ?? providerList.models[0]?.key ?? null);
  };

  /**
   * Settings is a full-screen page rather than a floating dialog: the model
   * list, presets, workspaces and plugin commands it edits all feed the chat
   * chrome behind it. Re-read them on the way out, so the composer shows what
   * was just saved instead of the list it cached at boot.
   */
  const handleSettingsOpenChange = (open: boolean) => {
    setSettingsOpen(open);
    if (open) return;
    setContextVersion((prev) => prev + 1);
    void refreshContext().catch((error) => console.error(error));
  };

  useEffect(() => {
    (async () => {
      try {
        await refreshContext();
        const list = await refreshSessions();
        if (list.length > 0) {
          setActiveId(list[0].id);
        } else {
          const created = await api.createSession();
          setSessions([created]);
          setActiveId(created.id);
        }
      } catch (error) {
        console.error(error);
      } finally {
        setBooting(false);
      }
    })();
  }, []);

  // The Python distribution owns the version; ask once per page load.
  useEffect(() => {
    let cancelled = false;
    void loadAppVersion().then((version) => {
      if (!cancelled) setAppVersion(version);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // The backend renames a session on first reply; keep the sidebar in sync.
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent).detail as {
        sessionId: string;
        title: string;
      };
      setSessions((prev) =>
        prev.map((session) =>
          session.id === detail.sessionId
            ? { ...session, title: detail.title }
            : session,
        ),
      );
    };
    window.addEventListener("amrita:session-title", handler);
    return () => window.removeEventListener("amrita:session-title", handler);
  }, []);

  // Token counters arrive with the run's `done` event.
  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent).detail as {
        sessionId: string | null;
        totals: SessionMeta["usage"];
      };
      if (!detail.sessionId) return;
      setSessions((prev) =>
        prev.map((session) =>
          session.id === detail.sessionId
            ? {
                ...session,
                usage: detail.totals,
                updated_at: Date.now() / 1000,
              }
            : session,
        ),
      );
    };
    window.addEventListener("amrita:usage", handler);
    return () => window.removeEventListener("amrita:usage", handler);
  }, []);

  /**
   * Keep the sidebar honest while something runs.
   *
   * A session that is working in the background has no open socket here — its
   * turn lives on the server — so the only way to know it finished is to ask.
   * Polling is limited to the time something is actually running.
   */
  useEffect(() => {
    if (runningIds.length === 0) return;
    const timer = window.setInterval(() => {
      void api
        .listSessions()
        .then((live) => {
          setRunningIds(
            live.sessions
              .filter((session) => session.running)
              .map((session) => session.id),
          );
          // Token counts and titles move with a background run too.
          setSessions((prev) =>
            prev.map((session) => {
              const fresh = live.sessions.find(
                (item) => item.id === session.id,
              );
              return fresh ? { ...session, ...fresh } : session;
            }),
          );
        })
        .catch(() => undefined);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [runningIds.length]);

  const replaceSession = (updated: SessionMeta) => {
    const apply = (list: SessionMeta[]) =>
      list.map((session) =>
        session.id === updated.id ? { ...session, ...updated } : session,
      );
    setSessions(apply);
    setArchived(apply);
  };

  /** Point the active conversation at a workspace, agent or model (per session). */
  const configureSession = async (config: {
    workspace?: string;
    agent?: string;
    model?: string;
  }) => {
    if (!activeId) return;
    const updated = await api.setSessionConfig(activeId, config);
    replaceSession(updated);
  };

  /**
   * A session belongs to a workspace, so a new one is created inside the
   * workspace it was asked for — the current conversation's, or the group the
   * user clicked. It never lands "nowhere" and then drifts.
   */
  const createSession = async (workspace?: string | null) => {
    const current = sessions.find((session) => session.id === activeId);
    const target =
      workspace ?? current?.workspace ?? activeWorkspace ?? undefined;
    // Reuse an empty session for this workspace; a null workspace means the default one.
    const defaultPath = activeWorkspace ?? workspaces[0]?.path ?? null;
    const where = (path: string | null | undefined) => path ?? defaultPath;
    const reusable = sessions.find(
      (session) =>
        session.message_count === 0 &&
        !session.archived &&
        where(session.workspace) === where(target),
    );
    if (reusable) {
      setActiveId(reusable.id);
      if (window.innerWidth < 900) setSidebarOpen(false);
      return;
    }
    const created = await api.createSession({ workspace: target });
    setSessions((prev) => [created, ...prev]);
    setActiveId(created.id);
    if (window.innerWidth < 900) setSidebarOpen(false);
  };

  /** After a deletion, make sure the open conversation still exists. */
  const landAfterDelete = (removed: Set<string>) => {
    if (activeId === null || !removed.has(activeId)) return;
    const remaining = sessions.filter((session) => !removed.has(session.id));
    if (remaining.length > 0) {
      setActiveId(remaining[0].id);
      return;
    }
    void api
      .createSession()
      .then((created) => {
        setSessions([created]);
        setActiveId(created.id);
      })
      .catch((error) => toast.error(String(error).replace(/^Error:\s*/, "")));
  };

  const deleteSession = async (id: string) => {
    await api.deleteSession(id);
    setSessions((prev) => prev.filter((session) => session.id !== id));
    setArchived((prev) => prev.filter((session) => session.id !== id));
    landAfterDelete(new Set([id]));
  };

  const deleteSessions = async (ids: string[]) => {
    const result = await api.deleteSessions(ids);
    const removed = new Set(result.deleted);
    setSessions((prev) => prev.filter((session) => !removed.has(session.id)));
    setArchived((prev) => prev.filter((session) => !removed.has(session.id)));
    landAfterDelete(removed);
    if (result.missing.length > 0) {
      toast.error(`${result.missing.length} 个会话已经不存在，未删除`);
    }
  };

  const archiveSessions = async (ids: string[]) => {
    const result = await api.archiveSessions(ids);
    const archivedNow = new Map(result.sessions.map((meta) => [meta.id, meta]));
    setSessions((prev) =>
      prev.filter((session) => !archivedNow.has(session.id)),
    );
    setArchived((prev) => [
      ...result.sessions,
      ...prev.filter((session) => !archivedNow.has(session.id)),
    ]);
    if (activeId !== null && archivedNow.has(activeId)) {
      const next = sessions.find((session) => !archivedNow.has(session.id));
      setActiveId(next?.id ?? null);
    }
    if (result.missing.length > 0) {
      toast.error(`${result.missing.length} 个会话已经不存在，未归档`);
    }
  };

  const renameSession = async (id: string, title: string) => {
    const updated = await api.renameSession(id, title);
    const apply = (list: SessionMeta[]) =>
      list.map((session) => (session.id === id ? updated : session));
    setSessions(apply);
    setArchived(apply);
  };

  /** Open the header title for editing; Enter/blur saves, Esc discards. */
  const beginRename = () => {
    if (!active || active.archived) return;
    renameCancelled.current = false;
    setTitleDraft(active.title);
    setRenaming(true);
  };

  const commitRename = async () => {
    setRenaming(false);
    if (renameCancelled.current) {
      renameCancelled.current = false;
      return;
    }
    if (!active) return;
    const title = titleDraft.trim();
    if (!title || title === active.title) return;
    try {
      await renameSession(active.id, title);
    } catch (error) {
      toast.error(`重命名失败：${String(error).replace(/^Error:\s*/, "")}`);
    }
  };

  const archiveSession = async (id: string, value: boolean) => {
    const updated = await api.archiveSession(id, value);
    if (value) {
      setSessions((prev) => prev.filter((session) => session.id !== id));
      setArchived((prev) => [
        updated,
        ...prev.filter((item) => item.id !== id),
      ]);
      if (activeId === id) {
        const next = sessions.find((session) => session.id !== id);
        setActiveId(next?.id ?? null);
      }
    } else {
      setArchived((prev) => prev.filter((session) => session.id !== id));
      setSessions((prev) => [updated, ...prev]);
    }
  };

  const unarchiveActive = async () => {
    if (activeId === null) return;
    try {
      await archiveSession(activeId, false);
    } catch (error) {
      toast.error(
        `取消归档失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  const branchSession = async (source: SessionMeta) => {
    const created = await api.branchSession(source.id);
    setSessions((prev) => [created, ...prev]);
    setActiveId(created.id);
  };

  /**
   * Fork from a single bubble. The backend keeps every entry up to and
   * including it, which works for a user prompt too — consecutive user turns
   * are valid, so "say it differently" does not need a reply first.
   */
  const branchAt = async (message: ChatMessage) => {
    if (!activeId) return;
    try {
      const created = await api.branchSession(activeId, {
        entry_id: message.id,
        // A bubble drawn during the run may carry a client-side id; role and text locate it.
        entry_role: message.role,
        entry_content: message.content,
      });
      setSessions((prev) => [created, ...prev]);
      setActiveId(created.id);
      toast.success("已从这条消息分叉");
    } catch (error) {
      toast.error(`分叉失败：${String(error).replace(/^Error:\s*/, "")}`);
    }
  };

  const active = useMemo(
    () =>
      [...sessions, ...archived].find((session) => session.id === activeId) ??
      null,
    [sessions, archived, activeId],
  );
  const activeArchived = active?.archived === true;

  return (
    <div className="flex h-full overflow-hidden bg-background">
      <aside
        className={cn(
          "z-30 flex h-full w-[264px] shrink-0 flex-col border-r border-sidebar-border bg-sidebar transition-[margin] duration-200",
          !sidebarOpen && "-ml-[264px]",
          "max-md:absolute max-md:shadow-xl",
        )}
      >
        <SessionSidebar
          sessions={sessions}
          archived={archived}
          workspaces={workspaces.map((item) => ({
            name: item.name,
            path: item.path,
            last_used: item.last_used,
          }))}
          activeWorkspace={active?.workspace ?? activeWorkspace}
          activeId={activeId}
          runningIds={runningIds}
          onSelect={(id) => {
            setActiveId(id);
            if (window.innerWidth < 900) setSidebarOpen(false);
          }}
          onCreate={() => void createSession()}
          onCreateIn={(path) => void createSession(path)}
          onDelete={deleteSession}
          onDeleteMany={deleteSessions}
          onArchiveMany={archiveSessions}
          onRename={renameSession}
          onArchive={archiveSession}
          onBranch={branchSession}
          onOpenSettings={() => setSettingsOpen(true)}
          version={appVersion}
        />
      </aside>

      {sidebarOpen && (
        <div
          className="fixed inset-0 z-20 bg-black/30 md:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-2 border-b border-border px-3 max-sm:h-16 max-sm:gap-1.5">
          <Button
            variant="ghost"
            size="icon-sm"
            className="max-sm:size-10"
            onClick={() => setSidebarOpen((prev) => !prev)}
            aria-label="Toggle sidebar"
          >
            <PanelLeftIcon />
          </Button>
          <div className="min-w-0 flex-1">
            {renaming && active ? (
              <input
                autoFocus
                value={titleDraft}
                onChange={(event) => setTitleDraft(event.target.value)}
                onBlur={() => void commitRename()}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.currentTarget.blur();
                  if (event.key === "Escape") {
                    renameCancelled.current = true;
                    event.currentTarget.blur();
                  }
                }}
                aria-label="会话标题"
                className="w-full rounded-sm border border-border bg-background px-1.5 py-0.5 text-sm font-medium outline-none focus:border-ring/60"
              />
            ) : (
              <button
                type="button"
                onClick={beginRename}
                disabled={!active || activeArchived}
                title={active && !activeArchived ? "重命名会话" : undefined}
                className="group/title flex max-w-full items-center gap-1.5 text-left disabled:cursor-default"
              >
                <h1 className="truncate text-sm font-medium max-sm:text-base">
                  {active?.title ?? "AmritaGO"}
                </h1>
                {active && !activeArchived && (
                  <PencilIcon className="size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/title:opacity-100" />
                )}
                {activeArchived && (
                  <span className="shrink-0 rounded-md border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    只读
                  </span>
                )}
              </button>
            )}
            {active && (
              <p className="truncate text-xs text-muted-foreground">
                {active.agent ?? "标准模式"} · {active.message_count} 条消息
                {active.usage && active.usage.total_tokens > 0
                  ? ` · ${active.usage.total_tokens} tok`
                  : ""}
              </p>
            )}
          </div>
          <Button
            variant="ghost"
            size="icon-sm"
            className="max-sm:size-10"
            asChild
          >
            <a
              href="https://github.com/AmritaBot/AmritaGO"
              target="_blank"
              rel="noreferrer"
              aria-label="GitHub 仓库"
              title="GitHub"
            >
              <GithubIcon />
            </a>
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            className="max-sm:size-10"
            onClick={cycle}
            title={`配色：${THEME_LABEL[theme]}（点击切换）`}
            aria-label={`配色：${THEME_LABEL[theme]}`}
          >
            <ThemeIcon />
          </Button>
        </header>

        {booting ? (
          <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
            正在启动…
          </div>
        ) : activeId ? (
          <ChatView
            key={activeId}
            sessionId={activeId}
            readOnly={activeArchived}
            onUnarchive={() => void unarchiveActive()}
            onTitleHint={(title) =>
              setSessions((prev) =>
                prev.map((session) =>
                  session.id === activeId ? { ...session, title } : session,
                ),
              )
            }
            workspaces={workspaces.map((item) => ({
              name: item.name,
              path: item.path,
            }))}
            activeWorkspace={active?.workspace ?? activeWorkspace}
            agents={agents.map((agent) => ({
              name: agent.name,
              title: agent.title,
              description: agent.description,
              workflow: agent.workflow,
              workflowTitle: agent.workflow_title,
              workflowMode: agent.workflow_mode,
              workflowModeLabel: agent.workflow_mode_label,
              workflowPinned: agent.workflow_pinned,
              access: agent.access,
            }))}
            models={models}
            activeAgent={active?.agent ?? activeAgent}
            activeModel={active?.model ?? activeModel}
            contextVersion={contextVersion}
            onRunningChange={(value) => {
              if (activeId) markRunning(activeId, value);
            }}
            onSelectWorkspace={async (path) => {
              // Apply the workspace to this session and future sessions.
              await configureSession({ workspace: path });
              await api.activateWorkspace(path);
              setActiveWorkspace(path);
              await refreshContext();
            }}
            onAddWorkspace={() => setAddWorkspaceOpen(true)}
            onSelectAgent={async (name) => {
              await configureSession({ agent: name });
              await api.activateAgent(name);
              setActiveAgent(name);
            }}
            onSelectModel={async (key) => {
              // The model belongs to this conversation; switching it must not re-point others.
              await configureSession({ model: key });
            }}
            onModelsChanged={() => {
              void refreshContext();
            }}
            onOpenSettings={(tab) => {
              setSettingsTab(tab ?? "providers");
              setSettingsOpen(true);
            }}
            onBranch={(message) => {
              void branchAt(message);
            }}
          />
        ) : (
          <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
            创建一个会话开始对话
          </div>
        )}
      </main>

      <SettingsDialog
        open={settingsOpen}
        onOpenChange={handleSettingsOpenChange}
        tab={settingsTab}
      />

      <PromptDialog
        open={addWorkspaceOpen}
        onOpenChange={setAddWorkspaceOpen}
        title="添加工作区"
        description="填一个本机的目录路径。加进来后会立刻切过去，之后的读写都在这个目录里。"
        label="工作区目录路径"
        placeholder="例如 C:\projects\my-app"
        confirmLabel="添加并切换"
        onSubmit={async (path) => {
          try {
            const entry = await api.addWorkspace(path);
            await api.activateWorkspace(entry.path);
            setActiveWorkspace(entry.path);
            await refreshContext();
            return null;
          } catch (error) {
            // Keep the dialog open so a mistyped path can be corrected.
            return String(error).replace(/^Error:\s*/, "");
          }
        }}
      />
    </div>
  );
}
