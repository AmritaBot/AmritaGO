import * as Popover from "@radix-ui/react-popover";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ChevronDownIcon,
  FolderIcon,
  GitBranchIcon,
  ListChecksIcon,
  Loader2Icon,
  EllipsisIcon,
  FolderPlusIcon,
  BellDotIcon,
  PinIcon,
  PinOffIcon,
  SquarePenIcon,
  PencilIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import type { HistoryEntry, SessionMeta } from "@/lib/api";
import { cn, relativeTime } from "@/lib/utils";
import { APP_VERSION } from "@/lib/version";

// Workspaces untouched for this long start folded; `last_used === 0` is exempt.
const IDLE_MS = 24 * 60 * 60 * 1000;
// Content recall fetches every candidate's transcript; this caps it at once.
const SEARCH_CONCURRENCY = 4;
const SNIPPET_RADIUS = 40;

interface Snippet {
  before: string;
  match: string;
  after: string;
}

/** Case-insensitive literal match; `null` when the needle is not in `text`. */
function findMatch(
  text: string,
  needle: string,
): { at: number; len: number } | null {
  if (!needle) return null;
  const haystack = text.toLowerCase();
  const index = haystack.indexOf(needle.toLowerCase());
  if (index < 0) return null;
  return { at: index, len: needle.length };
}

function snippetAround(text: string, at: number, len: number): Snippet {
  const start = Math.max(0, at - SNIPPET_RADIUS);
  const end = Math.min(text.length, at + len + SNIPPET_RADIUS);
  const flat = (part: string) => part.replace(/\s+/g, " ").trim();
  return {
    before: (start > 0 ? "…" : "") + flat(text.slice(start, at)),
    match: text.slice(at, at + len),
    after: flat(text.slice(at + len, end)) + (end < text.length ? "…" : ""),
  };
}

/** First hit across a transcript, user and assistant text alike. */
function searchHistory(
  entries: HistoryEntry[],
  needle: string,
): Snippet | null {
  for (const entry of entries) {
    const hit = findMatch(entry.content, needle);
    if (hit) return snippetAround(entry.content, hit.at, hit.len);
  }
  return null;
}

/** Pull at most `limit` fetches at a time, keeping order irrelevant to results. */
async function pooledMap<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const runners = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const index = next++;
        out[index] = await worker(items[index]);
      }
    },
  );
  await Promise.all(runners);
  return out;
}

function SessionRow({
  session,
  active,
  archived,
  running,
  onSelect,
  onRename,
  onArchive,
  onDelete,
  onBranch,
  selected = false,
  onToggle,
  pinned,
  onPin,
}: {
  session: SessionMeta & { waiting_approval?: boolean };
  pinned: boolean;
  onPin: () => void;
  active: boolean;
  archived: boolean;
  /** A turn for this session is alive server-side right now. */
  running: boolean;
  onSelect: () => void;
  onRename: (title: string) => void;
  onArchive: () => void;
  onDelete: () => void;
  onBranch: () => void;
  /** Ticked for a bulk archive / delete; shows the checkbox as checked. */
  selected?: boolean;
  /** Toggles membership in the bulk selection. */
  onToggle?: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(session.title);
  // Esc must not save; blur fires after the input is unmounted by Esc.
  const cancelled = useRef(false);

  const beginEdit = () => {
    cancelled.current = false;
    setDraft(session.title);
    setEditing(true);
  };

  const commitEdit = () => {
    setEditing(false);
    if (cancelled.current) {
      cancelled.current = false;
      return;
    }
    const title = draft.trim();
    if (title && title !== session.title) onRename(title);
  };

  const [menu, setMenu] = useState(false);
  const waiting = running && session.waiting_approval;
  const actions = archived
    ? [
        { label: "取消归档", icon: ArchiveRestoreIcon, run: onArchive },
        { label: "永久删除", icon: Trash2Icon, run: onDelete },
      ]
    : [
        {
          label: pinned ? "取消置顶" : "置顶会话",
          icon: pinned ? PinOffIcon : PinIcon,
          run: onPin,
        },
        { label: "重命名", icon: PencilIcon, run: beginEdit },
        { label: "创建分支", icon: GitBranchIcon, run: onBranch },
        { label: "归档会话", icon: ArchiveIcon, run: onArchive },
      ];
  return (
    <div
      className={cn(
        "group/row flex min-h-9 items-center gap-1 rounded-lg px-1 text-[13px] transition-colors hover:bg-sidebar-accent/60",
        (onToggle ? selected : active) &&
          "bg-sidebar-accent text-sidebar-accent-foreground",
        archived && "opacity-80",
      )}
      onContextMenu={(event) => {
        if (onToggle || editing) return;
        event.preventDefault();
        setMenu(true);
      }}
    >
      {onToggle && (
        <Checkbox
          checked={selected}
          onCheckedChange={onToggle}
          aria-label={`选择会话 ${session.title}`}
          className="ml-1 size-3.5"
        />
      )}
      {editing ? (
        <input
          autoFocus
          aria-label="重命名会话"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commitEdit}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Enter") event.currentTarget.blur();
            if (event.key === "Escape") {
              cancelled.current = true;
              event.currentTarget.blur();
            }
          }}
          className="min-w-0 flex-1 rounded-sm border border-border bg-background px-1.5 py-1 text-sm outline-none focus:border-ring"
        />
      ) : (
        <button
          type="button"
          aria-current={active ? "page" : undefined}
          title={`${session.title} · ${relativeTime(session.updated_at)} · ${session.usage.total_tokens} tok`}
          onClick={onToggle ?? onSelect}
          onDoubleClick={!onToggle && !archived ? beginEdit : undefined}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-2 text-left"
        >
          {waiting ? (
            <BellDotIcon className="size-3.5 shrink-0 text-primary" />
          ) : running ? (
            <Loader2Icon
              className="size-3.5 shrink-0 animate-spin text-primary"
              aria-label="正在运行"
            />
          ) : session.parent_id ? (
            <GitBranchIcon className="size-3.5 shrink-0 text-muted-foreground" />
          ) : null}
          <span className="truncate">{session.title}</span>
          {waiting && (
            <span className="shrink-0 text-[11px] font-medium text-primary">
              待确认
            </span>
          )}
          {archived && (
            <span className="shrink-0 text-[10px] text-muted-foreground">
              已归档
            </span>
          )}
        </button>
      )}
      {!onToggle && !editing && (
        <Popover.Root open={menu} onOpenChange={setMenu}>
          <Popover.Trigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`会话操作：${session.title}`}
              className={cn(
                "size-7 shrink-0 text-muted-foreground transition-opacity focus-visible:opacity-100 group-hover/row:opacity-100 pointer-coarse:opacity-100",
                !menu && !active && "opacity-0",
              )}
            >
              <EllipsisIcon />
            </Button>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content
              align="end"
              sideOffset={4}
              collisionPadding={8}
              aria-label="会话操作"
              className="z-50 w-40 rounded-xl border bg-popover p-1 text-popover-foreground shadow-lg"
            >
              {actions.map(({ label, icon: Icon, run }) => (
                <button
                  key={label}
                  type="button"
                  className={cn(
                    "flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm hover:bg-accent focus-visible:bg-accent",
                    run === onDelete && "text-destructive",
                  )}
                  onClick={() => {
                    setMenu(false);
                    run();
                  }}
                >
                  <Icon className="size-4" />
                  {label}
                </button>
              ))}
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
      )}
    </div>
  );
}

interface WorkspaceGroup {
  /** Absolute path; `""` when the registry is empty. */
  path: string;
  name: string;
  sessions: SessionMeta[];
}

/**
 * Bucket sessions by workspace.
 *
 * The list arrives in backend order, most recently used first, and that order
 * is kept so the list does not reshuffle whenever a session answers;
 * workspaces that are no longer registered (or a session pointing at a
 * directory that was removed) still get a group of their own instead of
 * disappearing. Sessions without a stored workspace belong to the default one,
 * which is what the backend falls back to.
 */
function groupByWorkspace(
  sessions: SessionMeta[],
  workspaces: { name: string; path: string; last_used: number }[],
  defaultWorkspace: string | null,
): WorkspaceGroup[] {
  const groups: WorkspaceGroup[] = workspaces.map((item) => ({
    path: item.path,
    name: item.name,
    sessions: [],
  }));
  const index = new Map(
    groups.map((group, position) => [group.path, position]),
  );
  const fallback = defaultWorkspace ?? groups[0]?.path ?? "";

  for (const session of sessions) {
    const key = session.workspace ?? fallback;
    let position = index.get(key);
    if (position === undefined) {
      // A directory that left the registry: keep its conversations visible.
      position = groups.length;
      groups.push({
        path: key,
        name: baseName(key) || "未登记目录",
        sessions: [],
      });
      index.set(key, position);
    }
    groups[position].sessions.push(session);
  }
  return groups;
}

function baseName(path: string): string {
  if (!path) return "";
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) ?? path;
}

export function SessionSidebar({
  sessions,
  archived,
  workspaces,
  activeWorkspace,
  activeId,
  runningIds = [],
  onSelect,
  onCreate,
  onCreateIn,
  onDelete,
  onRename,
  onArchive,
  onArchiveMany,
  onDeleteMany,
  onBranch,
  onOpenSettings,
  onCommands,
  onAddWorkspace,
  pinned,
  onPin,
  defaultWorkspace,
  version = APP_VERSION,
}: {
  sessions: SessionMeta[];
  archived: SessionMeta[];
  /** Registry order is already most-recently-used first. */
  workspaces: { name: string; path: string; last_used: number }[];
  /** Workspace of the open conversation, so its group can be marked. */
  activeWorkspace: string | null;
  activeId: string | null;
  /** Sessions with a live turn; their titles get the sheen. */
  runningIds?: string[];
  onSelect: (id: string) => void;
  /** New session in the current conversation's workspace. */
  onCreate: () => void;
  /** New session in a specific workspace. */
  onCreateIn: (path: string) => void;
  onDelete: (id: string) => void;
  onRename: (id: string, title: string) => void;
  onArchive: (id: string, archived: boolean) => void;
  /** Bulk versions; the sidebar confirms first, then hands over every ticked id. */
  onArchiveMany: (ids: string[]) => void;
  onDeleteMany: (ids: string[]) => void;
  onBranch: (session: SessionMeta) => void;
  onOpenSettings: () => void;
  onCommands: () => void;
  onAddWorkspace: () => void;
  pinned: string[];
  onPin: (id: string) => void;
  defaultWorkspace: string | null;
  /** Backend-reported version; falls back to the bundle's own. */
  version?: string;
}) {
  const [showArchive, setShowArchive] = useState(false);
  // Collapsed groups, by path; expanded is the default.
  const [collapsed, setCollapsed] = useState<string[]>([]);
  // One-shot: on first load fold workspaces idle for over IDLE_MS. Manual
  // toggles afterwards are never overridden.
  const autoCollapsed = useRef(false);
  useEffect(() => {
    if (autoCollapsed.current || workspaces.length === 0) return;
    autoCollapsed.current = true;
    const now = Date.now();
    // Backend timestamps are seconds; JS works in milliseconds.
    const idle = workspaces
      .filter(
        (item) => item.last_used > 0 && now - item.last_used * 1000 > IDLE_MS,
      )
      .map((item) => item.path);
    if (idle.length > 0) setCollapsed((prev) => [...prev, ...idle]);
  }, [workspaces]);
  // Multi-select mode: rows grow checkboxes only while this is on.
  const [selecting, setSelecting] = useState(false);
  // Search: titles match at once; transcript recall follows asynchronously.
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<Map<string, Snippet>>(new Map());
  const [searching, setSearching] = useState(false);
  const historyCache = useRef(new Map<string, HistoryEntry[]>());
  const searchToken = useRef(0);
  const needle = query.trim();
  const titleHits = useMemo(() => {
    if (!needle) return [];
    const all = [...sessions, ...archived];
    return all.filter((session) => findMatch(session.title, needle) !== null);
  }, [needle, sessions, archived]);
  const titleIds = useMemo(
    () => new Set(titleHits.map((s) => s.id)),
    [titleHits],
  );
  const contentHits = useMemo(
    () =>
      [...hits.entries()]
        .map(([id, snippet]) => {
          const session = [...sessions, ...archived].find(
            (item) => item.id === id,
          );
          return session ? { session, snippet } : null;
        })
        .filter(
          (item): item is { session: SessionMeta; snippet: Snippet } =>
            item !== null,
        ),
    [hits, sessions, archived],
  );

  useEffect(() => {
    if (!needle) {
      setHits(new Map());
      setSearching(false);
      return;
    }
    const token = ++searchToken.current;
    setHits(new Map());
    const candidates = [...sessions, ...archived]
      .filter((session) => !titleIds.has(session.id))
      .filter((session) => !historyCache.current.has(session.id));
    if (candidates.length > 0) setSearching(true);
    void (async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 200));
      await pooledMap(candidates, SEARCH_CONCURRENCY, async (session) => {
        if (token !== searchToken.current) return;
        try {
          const history = await api.history(session.id);
          historyCache.current.set(session.id, history.entries);
        } catch {
          // A session that will not load is skipped, not treated as a match.
        }
      });
      if (token !== searchToken.current) return;
      const found = new Map<string, Snippet>();
      for (const session of [...sessions, ...archived]) {
        if (titleIds.has(session.id)) continue;
        const cached = historyCache.current.get(session.id);
        const snippet = cached ? searchHistory(cached, needle) : null;
        if (snippet) found.set(session.id, snippet);
      }
      setHits(found);
      setSearching(false);
    })();
    return () => {
      searchToken.current++;
    };
  }, [needle, titleIds, sessions, archived]);
  // Live and archived selections are mutually exclusive, so the bulk bar offers one action.
  const [selected, setSelected] = useState<{
    live: string[];
    archived: string[];
  }>({ live: [], archived: [] });
  // What is waiting for a second click: one session, or the whole selection.
  const [pending, setPending] = useState<{
    ids: string[];
    label: string;
  } | null>(null);

  /** Tick or untick one session; picking from the other list drops that list's ticks. */
  const toggle = (id: string, kind: "live" | "archived") =>
    setSelected((prev) => {
      const same = prev[kind];
      const other = kind === "live" ? "archived" : "live";
      const next = same.includes(id)
        ? same.filter((item) => item !== id)
        : [...same, id];
      // Only a *new* tick clears the other list; unticking keeps the rest.
      return { [kind]: next, [other]: next.length > 0 ? [] : prev[other] } as {
        live: string[];
        archived: string[];
      };
    });

  const clearSelection = () => setSelected({ live: [], archived: [] });

  /** Tick or untick every session of one workspace; same exclusivity as a single tick. */
  const toggleWholeGroup = (
    members: SessionMeta[],
    kind: "live" | "archived",
  ) => {
    const ids = members.map((session) => session.id);
    setSelected((prev) => {
      const same = prev[kind];
      const other = kind === "live" ? "archived" : "live";
      const all = ids.length > 0 && ids.every((id) => same.includes(id));
      const next = all
        ? same.filter((id) => !ids.includes(id))
        : [...new Set([...same, ...ids])];
      return { [kind]: next, [other]: next.length > 0 ? [] : prev[other] } as {
        live: string[];
        archived: string[];
      };
    });
  };

  /** `true` = every member ticked, `"some"` = at least one, `false` = none. */
  const groupState = (members: SessionMeta[], ticked: string[]) => {
    if (members.length === 0) return false as const;
    const count = members.filter((session) =>
      ticked.includes(session.id),
    ).length;
    return count === members.length ? true : count > 0 ? "some" : false;
  };

  const archiveNow = (ids: string[]) => {
    if (!ids.length) return;
    clearSelection();
    if (ids.length === 1) onArchive(ids[0], true);
    else onArchiveMany(ids);
  };
  const askDelete = (session: SessionMeta) =>
    setPending({ ids: [session.id], label: `「${session.title}」` });

  const askDeleteMany = () => {
    const ids = selected.archived;
    if (!ids.length) return;
    const list = archived;
    const titles = list
      .filter((session) => ids.includes(session.id))
      .map((session) => session.title);
    const label =
      titles.length <= 2
        ? titles.map((title) => `「${title}」`).join("、")
        : `「${titles[0]}」等 ${titles.length} 个会话`;
    setPending({ ids: [...ids], label });
  };

  const pinnedSessions = selecting
    ? []
    : pinned.flatMap(
        (id) => sessions.find((session) => session.id === id) ?? [],
      );
  const groups = useMemo(
    () =>
      groupByWorkspace(
        selecting
          ? sessions
          : sessions.filter((session) => !pinned.includes(session.id)),
        workspaces,
        defaultWorkspace,
      ),
    [sessions, workspaces, selecting, pinned, defaultWorkspace],
  );
  const archivedGroups = useMemo(
    () => groupByWorkspace(archived, workspaces, defaultWorkspace),
    [archived, workspaces, defaultWorkspace],
  );
  const selectedLive = selected.live;
  const selectedArchived = selected.archived;
  const selectedCount = selectedLive.length + selectedArchived.length;

  const archivedActive = archived.some((s) => s.id === activeId);
  useEffect(() => {
    if (!activeId) return;
    if (archivedActive) setShowArchive(true);
    const key = (archivedActive ? "archived:" : "") + (activeWorkspace ?? "");
    setCollapsed((prev) => prev.filter((item) => item !== key));
  }, [activeId, activeWorkspace, archivedActive]);

  const row = (session: SessionMeta) => {
    const kind = session.archived ? "archived" : "live";
    return (
      <SessionRow
        session={session}
        active={activeId === session.id}
        archived={session.archived}
        running={runningIds.includes(session.id)}
        pinned={pinned.includes(session.id)}
        onPin={() => onPin(session.id)}
        onSelect={() => {
          onSelect(session.id);
          setQuery("");
        }}
        onRename={(title) => onRename(session.id, title)}
        onArchive={() =>
          session.archived
            ? onArchive(session.id, false)
            : archiveNow([session.id])
        }
        onDelete={() => askDelete(session)}
        onBranch={() => onBranch(session)}
        selected={selected[kind].includes(session.id)}
        onToggle={selecting ? () => toggle(session.id, kind) : undefined}
      />
    );
  };

  const toggleGroup = (path: string) => {
    setCollapsed((prev) =>
      prev.includes(path)
        ? prev.filter((item) => item !== path)
        : [...prev, path],
    );
  };

  return (
    <>
      <div className="flex h-14 items-center justify-between border-b border-sidebar-border px-3">
        {/*
          Text only: the mark lives in the conversation area, where it has room
          to be the mark instead of a favicon next to a heading. Repeating it in
          the corner only ever made it smaller.
        */}
        <div className="min-w-0 leading-tight">
          <div className="truncate text-[15px] font-semibold tracking-tight">
            AmritaGO
          </div>
          <div
            className="truncate font-mono text-[10px] text-muted-foreground"
            title={`版本 ${version}`}
          >
            v{version}
          </div>
        </div>
        <div className="flex items-center gap-0.5">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-pressed={selecting}
            className={cn(
              selecting && "bg-sidebar-accent text-sidebar-accent-foreground",
            )}
            onClick={() => {
              setSelecting((prev) => !prev);
              clearSelection();
            }}
            aria-label="多选"
            title={selecting ? "退出多选" : "多选：批量归档或删除"}
          >
            <ListChecksIcon />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="命令面板"
            title="命令面板 (Ctrl / ⌘ K)"
            onClick={onCommands}
          >
            <SearchIcon />
          </Button>
        </div>
      </div>
      <div className="space-y-2 px-3 pt-3 pb-2">
        <Button
          variant="outline"
          className="w-full justify-start gap-2 rounded-lg"
          onClick={onCreate}
        >
          <SquarePenIcon /> 新建会话
        </Button>
        <div className="relative">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") setQuery("");
            }}
            placeholder="搜索标题或对话内容"
            aria-label="搜索会话"
            className="h-8 pl-8 pr-7 text-[13px]"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="清除搜索"
              className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded-sm p-0.5 text-muted-foreground transition-colors hover:text-foreground"
            >
              <XIcon className="size-3.5" />
            </button>
          )}
        </div>
      </div>

      {selecting && selectedCount > 0 && (
        <div className="flex items-center gap-1 border-b border-sidebar-border px-2 py-1.5 text-[11px]">
          <span className="min-w-0 flex-1 truncate text-muted-foreground">
            已选 {selectedCount} 个
          </span>
          {selectedLive.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => archiveNow(selected.live)}
              title="把选中的会话移到归档"
            >
              <ArchiveIcon className="size-3" />
              归档 ({selectedLive.length})
            </Button>
          )}
          {selectedArchived.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              className="text-destructive hover:text-destructive"
              // Deleting stays an archive-only action, even in bulk.
              onClick={() => askDeleteMany()}
              title="永久删除选中的已归档会话"
            >
              <Trash2Icon className="size-3" />
              删除 ({selectedArchived.length})
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            onClick={clearSelection}
            title="取消选择"
          >
            取消
          </Button>
        </div>
      )}

      {needle ? (
        <div className="flex-1 overflow-y-auto px-2 py-2">
          <div className="flex flex-col gap-2">
            {titleHits.length === 0 &&
              contentHits.length === 0 &&
              !searching && (
                <p className="px-2 py-3 text-xs text-muted-foreground">
                  没有找到「{needle}」
                </p>
              )}
            {titleHits.length > 0 && (
              <section>
                <p className="px-2 py-1 text-[11px] text-muted-foreground">
                  标题匹配
                </p>
                <ul className="flex flex-col gap-0.5">
                  {titleHits.map((session) => (
                    <li key={session.id}>{row(session)}</li>
                  ))}
                </ul>
              </section>
            )}
            {contentHits.length > 0 && (
              <section>
                <p className="px-2 py-1 text-[11px] text-muted-foreground">
                  内容匹配
                </p>
                <ul className="flex flex-col gap-0.5">
                  {contentHits.map(({ session, snippet }) => (
                    <li key={session.id}>
                      {row(session)}
                      <p className="px-7 pb-1 text-[11px] leading-4 text-muted-foreground">
                        {snippet.before}
                        <mark className="rounded-xs bg-primary/15 px-0.5 text-foreground">
                          {snippet.match}
                        </mark>
                        {snippet.after}
                      </p>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            {searching && (
              <p className="flex items-center gap-1.5 px-2 py-1 text-[11px] text-muted-foreground">
                <Loader2Icon className="size-3 animate-spin" />
                正在检索对话内容…
              </p>
            )}
          </div>
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto px-2 py-2">
          <div className="flex flex-col gap-2">
            {pinnedSessions.length > 0 && (
              <section>
                <h2 className="flex items-center gap-1.5 px-2 pb-1 text-xs font-medium text-muted-foreground">
                  <PinIcon className="size-3.5" /> 置顶
                </h2>
                {pinnedSessions.map((session) => (
                  <div key={session.id}>{row(session)}</div>
                ))}
              </section>
            )}
            <div className="flex items-center justify-between px-2 text-xs font-medium text-muted-foreground">
              工作区
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="添加工作区"
                title="添加工作区"
                onClick={onAddWorkspace}
              >
                <FolderPlusIcon />
              </Button>
            </div>
            {groups.map((group) => {
              const isOpen = !collapsed.includes(group.path);
              const running = group.sessions.filter((s) =>
                runningIds.includes(s.id),
              );
              const waiting = running.some(
                (s: SessionMeta & { waiting_approval?: boolean }) =>
                  s.waiting_approval,
              );
              const isActiveGroup =
                activeWorkspace !== null && group.path === activeWorkspace;
              return (
                <section key={group.path || "__default"}>
                  <div
                    className={cn(
                      "group/head flex items-center gap-1 rounded-md px-2 py-1.5",
                      "hover:bg-sidebar-accent/50",
                    )}
                  >
                    {/* The checkbox is a button, so it sits beside the header
                      button rather than inside it. */}
                    {selecting && (
                      <Checkbox
                        checked={
                          groupState(group.sessions, selectedLive) === true
                        }
                        indeterminate={
                          groupState(group.sessions, selectedLive) === "some"
                        }
                        disabled={group.sessions.length === 0}
                        onCheckedChange={() =>
                          toggleWholeGroup(group.sessions, "live")
                        }
                        aria-label={`选择 ${group.name} 的全部会话`}
                        className="size-3.5"
                      />
                    )}
                    <button
                      type="button"
                      aria-expanded={isOpen}
                      onClick={() => toggleGroup(group.path)}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                      title={group.path || group.name}
                    >
                      {!selecting && (
                        <ChevronDownIcon
                          className={cn(
                            "size-3 shrink-0 text-muted-foreground transition-transform",
                            !isOpen && "-rotate-90",
                          )}
                        />
                      )}
                      <FolderIcon
                        className={cn(
                          "size-3.5 shrink-0",
                          isActiveGroup
                            ? "text-sidebar-accent-foreground"
                            : "text-muted-foreground",
                        )}
                      />
                      <span
                        className={cn(
                          "truncate text-[12px] font-medium tracking-wide",
                          isActiveGroup
                            ? "text-sidebar-accent-foreground"
                            : "text-muted-foreground",
                        )}
                      >
                        {group.name}
                      </span>
                      <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                        {group.sessions.length}
                      </span>
                      {!isOpen && running.length > 0 && (
                        <span className="ml-auto shrink-0 text-[11px] text-primary">
                          {waiting ? "待确认" : `${running.length} 运行中`}
                        </span>
                      )}
                    </button>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
                      onClick={() => {
                        setQuery("");
                        onCreateIn(group.path);
                      }}
                      aria-label={`在 ${group.name} 新建会话`}
                      title={`在 ${group.name} 新建会话`}
                    >
                      <PlusIcon className="size-3.5" />
                    </Button>
                  </div>

                  {isOpen && (
                    <ul className="mt-0.5 flex flex-col gap-0.5">
                      {group.sessions.map((session) => (
                        <li key={session.id}>{row(session)}</li>
                      ))}
                      {group.sessions.length === 0 &&
                        !pinnedSessions.some(
                          (s) =>
                            (s.workspace ?? defaultWorkspace) === group.path,
                        ) && (
                          <li className="px-7 py-1 text-[11px] text-muted-foreground">
                            这个工作区还没有会话
                          </li>
                        )}
                    </ul>
                  )}
                </section>
              );
            })}
            {groups.length === 0 && (
              <p className="px-2 py-1 text-xs text-muted-foreground">
                还没有会话
              </p>
            )}
          </div>

          <button
            type="button"
            onClick={() => setShowArchive((prev) => !prev)}
            className="mt-3 flex w-full items-center gap-1 rounded-md px-2 py-1.5 text-[11px] font-medium tracking-wider text-muted-foreground uppercase transition-colors hover:bg-sidebar-accent/60"
          >
            <ArchiveIcon className="size-3" />
            归档 {archived.length > 0 ? `(${archived.length})` : ""}
            <ChevronDownIcon
              className={cn(
                "ml-auto size-3 transition-transform",
                showArchive && "rotate-180",
              )}
            />
          </button>
          {showArchive && (
            <div className="mt-1 flex flex-col gap-2">
              {archivedGroups
                .filter((group) => group.sessions.length > 0)
                .map((group) => {
                  const key = `archived:${group.path}`;
                  const isOpen = !collapsed.includes(key);
                  const state = groupState(group.sessions, selectedArchived);
                  return (
                    <section key={key}>
                      <div
                        className={cn(
                          "group/head flex items-center gap-1 rounded-md px-2 py-1.5",
                          "hover:bg-sidebar-accent/50",
                        )}
                      >
                        {selecting && (
                          <Checkbox
                            checked={state === true}
                            indeterminate={state === "some"}
                            onCheckedChange={() =>
                              toggleWholeGroup(group.sessions, "archived")
                            }
                            aria-label={`选择 ${group.name} 的全部已归档会话`}
                            className="size-3.5"
                          />
                        )}
                        <button
                          type="button"
                          onClick={() => toggleGroup(key)}
                          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                          title={group.path || group.name}
                        >
                          {!selecting && (
                            <ChevronDownIcon
                              className={cn(
                                "size-3 shrink-0 text-muted-foreground transition-transform",
                                !isOpen && "-rotate-90",
                              )}
                            />
                          )}
                          <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" />
                          <span className="truncate text-[12px] font-medium tracking-wide text-muted-foreground">
                            {group.name}
                          </span>
                          <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                            {group.sessions.length}
                          </span>
                        </button>
                      </div>
                      {isOpen && (
                        <ul className="mt-0.5 flex flex-col gap-0.5">
                          {group.sessions.map((session) => (
                            <li key={session.id}>{row(session)}</li>
                          ))}
                        </ul>
                      )}
                    </section>
                  );
                })}
              {archived.length === 0 && (
                <p className="px-2 py-1 text-xs text-muted-foreground">
                  归档为空
                </p>
              )}
            </div>
          )}
        </div>
      )}

      <div className="border-t border-sidebar-border p-2">
        <Button
          variant="ghost"
          className="w-full justify-start gap-2"
          onClick={onOpenSettings}
        >
          <SettingsIcon />
          设置
        </Button>
      </div>

      <ConfirmDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) setPending(null);
        }}
        title={
          pending && pending.ids.length > 1
            ? `永久删除这 ${pending.ids.length} 个会话？`
            : "永久删除这个会话？"
        }
        description={
          pending && <>{pending.label}的消息、用量记录会一起删掉，无法恢复。</>
        }
        confirmLabel="永久删除"
        destructive
        onConfirm={() => {
          if (!pending) return;
          const { ids } = pending;
          clearSelection();
          if (ids.length === 1) onDelete(ids[0]);
          else onDeleteMany(ids);
        }}
      />
    </>
  );
}
