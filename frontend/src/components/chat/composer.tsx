/**
 * Composer: the input surface shown in the reference UI.
 *
 * Layout mirrors it exactly — a column of two rows:
 *
 *   row 1: workspace switcher · agent-mode switcher
 *   row 2 (box): placeholder/"+" · permission chip …… model switcher · send
 *
 * Behaviours that matter:
 * - `/` opens a command palette filtered as you type (only commands that
 *   actually exist are listed — no invented entries).
 * - `@` is reserved for file/thread mentions; here it just hints, because
 *   the workspace file index is not part of this app yet.
 * - The send button is a circle and only enabled for non-empty input, matching
 *   the reference.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArchiveIcon,
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  CircleAlertIcon,
  FileTextIcon,
  FolderIcon,
  FolderPlusIcon,
  ImageIcon,
  InfoIcon,
  LoaderCircleIcon,
  LockIcon,
  PlusIcon,
  ShieldCheckIcon,
  ShieldIcon,
  ShieldAlertIcon,
  SquareIcon,
  TerminalIcon,
  XIcon,
  ZapIcon,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import type {
  AccessMode,
  InjectCapability,
  ModelOption,
  StopMode,
} from "@/lib/api";
import { cn } from "@/lib/utils";

export type Permission = AccessMode;

/** Pastes at or above this length become a file instead of text. */
export const LONG_PASTE = 4000;

export interface AgentOption {
  name: string;
  title: string;
  description: string;
  workflow?: string | null;
  workflowTitle?: string | null;
  /** Which loop the preset runs: 直接回答 / 标准 ReAct / 步进 ReAct. */
  workflowMode?: string | null;
  workflowModeLabel?: string | null;
  /** `false` when the preset follows the globally active workflow. */
  workflowPinned?: boolean;
  /** Modes the preset declares; `null` means "all of them". */
  access?: Permission[] | null;
}

export interface WorkspaceOption {
  name: string;
  path: string;
}

export interface PendingAttachment {
  id: string;
  kind: "image" | "text";
  name: string;
  size: number;
  url?: string | null;
  path?: string | null;
}

export interface GuardState {
  /** Why sending is blocked right now, if it is. */
  blocked: string | null;
  /** True when there is no usable model configured. */
  needsModel: boolean;
}

export interface CommandOption {
  name: string;
  title: string;
  description: string;
  icon?: "compact" | "permission" | "model" | "export" | "feedback" | "file";
  /** `builtin` or the plugin that registered it; only used as a hint in the palette. */
  source?: string;
}

const PERMISSIONS: Record<
  Permission,
  { label: string; description: string; icon: typeof ShieldIcon }
> = {
  readonly: {
    label: "仅可查看",
    description: "只读，不改动文件",
    icon: ShieldIcon,
  },
  workspace: {
    label: "工作区内修改",
    description: "可写入当前工作区",
    icon: ShieldCheckIcon,
  },
  full: {
    label: "完全权限",
    description: "不限制写入范围",
    icon: ShieldAlertIcon,
  },
};

const COMMAND_ICONS = {
  compact: ArchiveIcon,
  permission: ShieldIcon,
  model: TerminalIcon,
  export: ArrowUpIcon,
  feedback: ArrowUpIcon,
  file: PlusIcon,
};

/**
 * `reasoning_effort` levels the model switcher offers.
 *
 * The value goes to the provider verbatim and providers accept different
 * subsets, so this is a shortlist rather than a contract. `""` means "keep
 * the core default" — for a model with 思考 enabled that is `high`, for the
 * rest no `reasoning_effort` is sent at all.
 */
const THINKING_EFFORTS = [
  { value: "", label: "默认（思考模型为 high）" },
  { value: "minimal", label: "minimal · 最少" },
  { value: "low", label: "low · 低" },
  { value: "medium", label: "medium · 中" },
  { value: "high", label: "high · 高" },
  { value: "xhigh", label: "xhigh · 更高" },
  { value: "max", label: "max · 最大" },
];

export function Composer({
  busy,
  stopping,
  pendingPrompt,
  inject,
  seed,
  onSeedConsumed,
  workspaces,
  activeWorkspace,
  agents,
  activeAgent,
  models,
  activeModel,
  permission,
  allowedPermissions,
  attachments,
  guard,
  onSend,
  onStop,
  onRevoke,
  onAttach,
  onRemoveAttachment,
  onSelectWorkspace,
  onAddWorkspace,
  onSelectAgent,
  onSelectModel,
  onSelectPermission,
  onConfigureModel,
  onCommand,
  commands: serverCommands,
  readOnly = false,
}: {
  busy: boolean;
  /** Archived session: the whole box is view-only and nothing can be sent. */
  readOnly?: boolean;
  /** A stop was requested and the turn has not ended yet. */
  stopping?: boolean;
  /** The message waiting to become the next turn. */
  pendingPrompt?: { content: string } | null;
  /** What the running workflow can do about a mid-run message. */
  inject?: InjectCapability | null;
  /** Text to put back in the box, e.g. a queued message that was withdrawn. */
  seed?: string | null;
  onSeedConsumed?: () => void;
  workspaces: WorkspaceOption[];
  activeWorkspace: string | null;
  agents: AgentOption[];
  activeAgent: string;
  models: ModelOption[];
  activeModel: string | null;
  permission: Permission;
  /** Modes the active preset may use. Empty/undefined means "no restriction". */
  allowedPermissions?: Permission[];
  attachments: PendingAttachment[];
  guard: GuardState;
  /**
   * Send text. While a turn runs the text is queued for the next turn, and
   * *mode* says how the running turn should end: `graceful` waits for the
   * declared boundary, `immediate` cuts it now.
   */
  onSend: (text: string, mode?: StopMode) => void;
  onStop: (mode: StopMode) => void;
  onRevoke: () => void;
  onAttach: (files: File[]) => void;
  onRemoveAttachment: (id: string) => void;
  onSelectWorkspace: (path: string) => void;
  onAddWorkspace: () => void;
  onSelectAgent: (name: string) => void;
  onSelectModel: (name: string) => void;
  onSelectPermission: (value: Permission) => void;
  /** Change one model attribute from the switcher (e.g. `thinking_effort`). */
  onConfigureModel: (
    key: string,
    patch: { thinking_effort: string | null },
  ) => void;
  onCommand: (name: string) => void;
  /** Commands the backend will intercept (`/compact`, plugin commands, …). */
  commands?: CommandOption[];
}) {
  const [draft, setDraft] = useState("");
  const [open, setOpen] = useState<
    "workspace" | "agent" | "permission" | "model" | null
  >(null);
  const [commandIndex, setCommandIndex] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // A revoked queue item returns to the box unless something newer was typed.
  useEffect(() => {
    if (seed === null || seed === undefined) return;
    setDraft((prev) => (prev.trim() ? prev : seed));
    onSeedConsumed?.();
    textareaRef.current?.focus();
  }, [seed, onSeedConsumed]);

  const clientCommands: CommandOption[] = useMemo(
    () => [
      {
        name: "permission",
        title: "权限",
        description: "切换权限预设（沙箱模式与审批策略）",
        icon: "permission",
      },
      {
        name: "model",
        title: "模型",
        description: "选择本会话使用的模型",
        icon: "model",
      },
      {
        name: "agent",
        title: "Agent",
        description: "切换 Agent 预设",
        icon: "permission",
      },
    ],
    [],
  );

  // Open local command popovers and send other commands to the backend.
  const commands = useMemo(
    () => [...clientCommands, ...(serverCommands ?? [])],
    [clientCommands, serverCommands],
  );

  /** `/xxx` at the very start of the input opens the palette. */
  const slashQuery = useMemo(() => {
    const match = /^\/([a-zA-Z\u4e00-\u9fa5]*)$/.exec(draft.trim());
    return match ? match[1].toLowerCase() : null;
  }, [draft]);

  const filteredCommands = useMemo(() => {
    if (slashQuery === null) return [];
    return commands.filter(
      (command) =>
        command.name.includes(slashQuery) || command.title.includes(slashQuery),
    );
  }, [commands, slashQuery]);

  useEffect(() => setCommandIndex(0), [slashQuery]);

  // Close popovers on outside click.
  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(null);
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, []);

  const activeWorkspaceName =
    workspaces.find((item) => item.path === activeWorkspace)?.name ??
    "默认工作区";
  const agentLabel =
    agents.find((item) => item.name === activeAgent)?.title ?? "标准模式";
  const activeEntry = models.find((item) => item.key === activeModel) ?? null;
  const activeLabel = activeEntry
    ? `${activeEntry.model} · ${activeEntry.provider}`
    : activeModel
      ? (activeModel.split("::").at(-1) ?? activeModel)
      : "未选择模型";

  const canSend =
    !readOnly &&
    !busy &&
    (filteredCommands.length > 0 ||
      (!guard.blocked && (draft.trim().length > 0 || attachments.length > 0)));

  // While busy, the primary button queues this draft for the next turn.
  const hasInput = draft.trim().length > 0 || attachments.length > 0;
  // `graceful` is a real choice only when the workflow declared a boundary.
  const graceful = Boolean(inject?.graceful);
  const boundary = inject?.boundary || "下一个安全点";
  const offerMode: StopMode = stopping ? "immediate" : "graceful";

  /** Queue the draft for the next turn, ending this one in *mode*. */
  const offer = (mode: StopMode) => {
    if (readOnly) return;
    if (slashQuery !== null && filteredCommands.length > 0) {
      runCommand(filteredCommands[commandIndex]);
      return;
    }
    if (!hasInput) return;
    onSend(draft, mode);
    setDraft("");
  };

  const submit = () => {
    if (readOnly) return;
    if (busy) {
      // The parent routes this to the queue; it knows the workflow capability.
      offer(graceful ? "graceful" : "immediate");
      return;
    }
    // Handle slash commands before model guards so /help works without a model.
    if (slashQuery !== null && filteredCommands.length > 0) {
      runCommand(filteredCommands[commandIndex]);
      return;
    }
    if (!draft.trim() && attachments.length === 0) return;
    if (guard.blocked) {
      onCommand("blocked");
      return;
    }
    onSend(draft);
    setDraft("");
  };

  const runCommand = (command: CommandOption) => {
    setDraft("");
    if (readOnly) return;
    if (command.name === "permission") setOpen("permission");
    else if (command.name === "model") setOpen("model");
    else if (command.name === "agent") setOpen("agent");
    // Send other commands as messages for backend handling.
    else onSend(`/${command.name}`);
  };

  /**
   * Paste handling. An image becomes an attachment; a very long text paste
   * becomes a file instead of a wall of text in a textarea. Both keep the
   * composer usable and stop a stray Ctrl+V from turning a prompt into
   * something the model has to re-read every round.
   */
  const onPaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(event.clipboardData.items);
    const images = items
      .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null);
    if (images.length > 0) {
      event.preventDefault();
      onAttach(images);
      return;
    }

    const text = event.clipboardData.getData("text/plain");
    if (text.length >= LONG_PASTE) {
      const hasSelection =
        textareaRef.current !== null &&
        textareaRef.current.selectionStart !== textareaRef.current.selectionEnd;
      if (!hasSelection) {
        event.preventDefault();
        onAttach([
          new File(
            [text],
            `pasted-${new Date().toISOString().slice(11, 19)}.txt`,
            {
              type: "text/plain",
            },
          ),
        ]);
      }
    }
  };

  const PermissionIcon = PERMISSIONS[permission].icon;
  // Show a fixed label when the preset allows only one access mode.
  const choiceModes: Permission[] =
    allowedPermissions && allowedPermissions.length > 0
      ? allowedPermissions
      : (Object.keys(PERMISSIONS) as Permission[]);
  const permissionLocked = choiceModes.length === 1;

  return (
    <div
      ref={rootRef}
      className={cn(
        "relative mx-auto w-full max-w-3xl px-4 pb-4",
        readOnly && "opacity-60",
      )}
    >
      {/* row 1 — workspace + agent */}
      <div className="mb-2 flex items-center gap-1">
        <Popover
          open={open === "workspace"}
          onOpenChange={(value) => setOpen(value ? "workspace" : null)}
          disabled={readOnly}
          trigger={
            <>
              <FolderIcon className="size-4" />
              <span>{activeWorkspaceName}</span>
              <ChevronDownIcon className="size-3.5 opacity-60" />
            </>
          }
        >
          {workspaces.map((workspace) => (
            <MenuItem
              key={workspace.path}
              active={workspace.path === activeWorkspace}
              onClick={() => {
                onSelectWorkspace(workspace.path);
                setOpen(null);
              }}
              icon={<FolderIcon className="size-4" />}
              title={workspace.name}
              subtitle={workspace.path}
            />
          ))}
          <MenuItem
            onClick={() => {
              onAddWorkspace();
              setOpen(null);
            }}
            icon={<FolderPlusIcon className="size-4" />}
            title="添加工作区…"
          />
        </Popover>

        <Popover
          open={open === "agent"}
          onOpenChange={(value) => setOpen(value ? "agent" : null)}
          disabled={readOnly}
          trigger={
            <>
              <TerminalIcon className="size-4" />
              <span>{agentLabel}</span>
              <ChevronDownIcon className="size-3.5 opacity-60" />
            </>
          }
          wide
        >
          {agents.map((agent) => (
            <MenuItem
              key={agent.name}
              active={agent.name === activeAgent}
              onClick={() => {
                onSelectAgent(agent.name);
                setOpen(null);
              }}
              title={agent.title}
              subtitle={[
                // Surface the workflow because it distinguishes these presets.
                agent.workflowPinned === false
                  ? "跟随全局工作流"
                  : agent.workflowModeLabel,
                agent.description,
              ]
                .filter(Boolean)
                .join(" · ")}
            />
          ))}
        </Popover>

        {readOnly && (
          <span
            className="ml-auto inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground"
            title="会话已归档，取消归档后才能继续对话"
          >
            <ArchiveIcon className="size-3.5" />
            只读
          </span>
        )}
      </div>

      {/* row 2 — input box */}
      <div
        className={cn(
          "relative rounded-2xl border border-border bg-card shadow-sm",
          !readOnly && "focus-within:border-ring/60",
        )}
      >
        {slashQuery !== null && filteredCommands.length > 0 && (
          <div className="absolute bottom-full left-0 z-30 mb-2 w-full overflow-hidden rounded-xl border border-border bg-popover shadow-lg">
            <div className="px-3 py-1.5 text-[11px] text-muted-foreground">
              指令
            </div>
            {filteredCommands.map((command, index) => {
              const Icon = command.icon
                ? COMMAND_ICONS[command.icon]
                : TerminalIcon;
              return (
                <button
                  key={command.name}
                  type="button"
                  onMouseEnter={() => setCommandIndex(index)}
                  onClick={() => runCommand(command)}
                  className={cn(
                    "flex w-full items-center gap-2 px-3 py-2 text-left text-sm",
                    index === commandIndex && "bg-accent",
                  )}
                >
                  <Icon className="size-4 shrink-0 text-muted-foreground" />
                  <span>{command.title}</span>
                  <span className="text-xs text-muted-foreground">
                    {command.name}
                  </span>
                  <span className="ml-auto text-xs text-muted-foreground">
                    {command.description}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-1.5 border-b border-border px-3 py-2">
            {attachments.map((item) => (
              <span
                key={item.id}
                className="group inline-flex max-w-56 items-center gap-1.5 rounded-md border border-border bg-muted/40 py-1 pr-1 pl-2 text-[11px]"
              >
                {item.kind === "image" ? (
                  <ImageIcon className="size-3 shrink-0 text-muted-foreground" />
                ) : (
                  <FileTextIcon className="size-3 shrink-0 text-muted-foreground" />
                )}
                <span className="truncate" title={item.name}>
                  {item.name}
                </span>
                <button
                  type="button"
                  onClick={() => onRemoveAttachment(item.id)}
                  className="rounded p-0.5 text-muted-foreground hover:bg-accent"
                  aria-label={`移除 ${item.name}`}
                >
                  <XIcon className="size-3" />
                </button>
              </span>
            ))}
          </div>
        )}

        {pendingPrompt && (
          <div className="flex items-center gap-1.5 border-b border-border px-3 py-2">
            <ArrowUpIcon className="size-3 shrink-0 text-muted-foreground" />
            <span
              className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground"
              title={pendingPrompt.content}
            >
              下一轮：{pendingPrompt.content}
            </span>
            {busy && (
              <button
                type="button"
                onClick={() => onStop("immediate")}
                className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent"
                aria-label="立即插入这条消息"
                title="立即插入：中断本轮，马上发送"
              >
                <ZapIcon className="size-3" />
              </button>
            )}
            <button
              type="button"
              onClick={onRevoke}
              className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent"
              aria-label="撤销这条待发送消息"
              title="撤销发送"
            >
              <XIcon className="size-3" />
            </button>
          </div>
        )}

        <textarea
          ref={textareaRef}
          value={draft}
          disabled={readOnly}
          onChange={(event) => setDraft(event.target.value)}
          onPaste={onPaste}
          onKeyDown={(event) => {
            if (slashQuery !== null && filteredCommands.length > 0) {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setCommandIndex((prev) => (prev + 1) % filteredCommands.length);
                return;
              }
              if (event.key === "ArrowUp") {
                event.preventDefault();
                setCommandIndex(
                  (prev) =>
                    (prev - 1 + filteredCommands.length) %
                    filteredCommands.length,
                );
                return;
              }
            }
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              submit();
            }
          }}
          rows={1}
          placeholder={
            readOnly
              ? "会话已归档，取消归档后才能继续对话"
              : "描述你想要构建的内容，/ 调用指令，@ 文件或对话；可直接粘贴图片"
          }
          className="max-h-56 min-h-[76px] w-full resize-none bg-transparent px-4 pt-3 pb-2 text-sm leading-6 outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed max-sm:min-h-[96px] max-sm:text-base max-sm:leading-7"
        />

        <div className="flex items-center gap-1 px-2 pt-1 pb-2 max-sm:gap-1.5 max-sm:px-1.5 max-sm:pt-1.5 max-sm:pb-2.5">
          <input
            ref={fileRef}
            type="file"
            multiple
            accept="image/*,text/*,.md,.json,.yaml,.yml,.log"
            className="hidden"
            onChange={(event) => {
              const files = Array.from(event.target.files ?? []);
              if (files.length > 0) onAttach(files);
              event.target.value = "";
            }}
          />
          <Button
            variant="ghost"
            size="icon-sm"
            className="rounded-full max-sm:size-10"
            aria-label="添加附件"
            disabled={readOnly}
            onClick={() => fileRef.current?.click()}
          >
            <PlusIcon />
          </Button>

          {permissionLocked ? (
            <span
              className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs whitespace-nowrap text-muted-foreground max-sm:h-10 max-sm:text-[13px]"
              title="当前 Agent 预设固定了这个权限级别"
            >
              <PermissionIcon className="size-4" />
              <span>{PERMISSIONS[permission].label}</span>
              <LockIcon className="size-3 opacity-60" />
            </span>
          ) : (
            <Popover
              open={open === "permission"}
              onOpenChange={(value) => setOpen(value ? "permission" : null)}
              disabled={readOnly}
              trigger={
                <>
                  <PermissionIcon className="size-4" />
                  <span>{PERMISSIONS[permission].label}</span>
                  <ChevronDownIcon className="size-3.5 opacity-60" />
                </>
              }
              triggerClassName="text-muted-foreground"
            >
              {choiceModes.map((key) => {
                const item = PERMISSIONS[key];
                const Icon = item.icon;
                return (
                  <MenuItem
                    key={key}
                    active={key === permission}
                    onClick={() => {
                      onSelectPermission(key);
                      setOpen(null);
                    }}
                    icon={<Icon className="size-4" />}
                    title={item.label}
                    subtitle={item.description}
                  />
                );
              })}
            </Popover>
          )}

          <div className="ml-auto flex items-center gap-1">
            <Popover
              open={open === "model"}
              onOpenChange={(value) => setOpen(value ? "model" : null)}
              disabled={readOnly}
              trigger={
                <>
                  <span
                    className="max-w-40 truncate max-sm:max-w-24"
                    title={activeLabel}
                  >
                    {activeLabel}
                  </span>
                  <ChevronDownIcon className="size-3.5 opacity-60" />
                </>
              }
              align="end"
              triggerClassName="text-muted-foreground"
            >
              {models.length === 0 && (
                <div className="px-3 py-2 text-xs text-muted-foreground">
                  还没有模型，去设置里添加
                </div>
              )}
              {models.map((model) => (
                <MenuItem
                  key={model.key}
                  active={model.key === activeModel}
                  onClick={() => {
                    onSelectModel(model.key);
                    setOpen(null);
                  }}
                  title={model.model}
                  subtitle={model.provider}
                />
              ))}
              {activeEntry && (
                <div className="mt-1 border-t border-border px-2.5 pt-2 pb-1.5">
                  <label
                    htmlFor="model-thinking-effort"
                    className="text-[11px] text-muted-foreground"
                  >
                    思考强度（thinking_effort）
                  </label>
                  <select
                    id="model-thinking-effort"
                    value={activeEntry.thinking_effort ?? ""}
                    onChange={(event) =>
                      onConfigureModel(activeEntry.key, {
                        thinking_effort: event.target.value || null,
                      })
                    }
                    className="mt-1 w-full rounded-md border border-input bg-popover px-2 py-1 text-xs text-popover-foreground"
                  >
                    {THINKING_EFFORTS.map((item) => (
                      <option key={item.value} value={item.value}>
                        {item.label}
                      </option>
                    ))}
                  </select>
                  <p className="mt-1 text-[10px] leading-4 text-muted-foreground">
                    作为 <code>reasoning_effort</code>{" "}
                    发给模型，只对这个模型生效； 服务商不支持时会忽略该参数。
                  </p>
                </div>
              )}
            </Popover>

            <Button
              size="icon"
              className="size-8 rounded-full max-sm:size-10"
              onClick={busy && !hasInput ? () => onStop(offerMode) : submit}
              // While stopping, the force button below is the escape hatch.
              disabled={readOnly || (!busy && !canSend) || Boolean(stopping)}
              aria-label={
                busy
                  ? hasInput
                    ? graceful
                      ? "本轮结束后发送"
                      : "立即结束本轮并发送"
                    : stopping
                      ? "正在停止"
                      : "停止生成"
                  : "发送"
              }
              title={
                busy
                  ? hasInput
                    ? graceful
                      ? `本轮结束后发送（会在「${boundary}」停止）`
                      : "立即结束本轮并发送"
                    : "停止本轮"
                  : "发送"
              }
            >
              {busy ? (
                !hasInput && stopping ? (
                  <LoaderCircleIcon className="size-3.5 animate-spin" />
                ) : hasInput ? (
                  <ArrowUpIcon className="size-4" />
                ) : (
                  <SquareIcon className="size-3.5" />
                )
              ) : (
                <ArrowUpIcon className="size-4" />
              )}
            </Button>
            {busy && hasInput && graceful && (
              <Button
                size="icon"
                variant="outline"
                className="size-8 rounded-full max-sm:size-10"
                onClick={() => offer("immediate")}
                aria-label="立即插入"
                title="立即插入：中断本轮，马上发送（不等安全点）"
              >
                <ZapIcon className="size-3.5" />
              </Button>
            )}
          </div>
        </div>

        {busy && inject && (
          <div className="flex items-start gap-2 border-t border-border px-3 py-1.5 text-[11px] text-muted-foreground">
            <InfoIcon className="mt-0.5 size-3 shrink-0" />
            <span className="min-w-0 flex-1">
              {stopping
                ? "正在等待本轮结束…闪电按钮可立即中断并发送"
                : inject.graceful
                  ? `发送会排队到下一轮，本轮在「${boundary}」结束；闪电按钮立即中断并发送`
                  : "这个工作流没有安全停止点，发送会立即结束本轮"}
            </span>
          </div>
        )}

        {guard.blocked && (
          <div className="flex items-start gap-2 border-t border-border px-3 py-1.5 text-[11px] text-amber-700 dark:text-amber-400">
            <CircleAlertIcon className="mt-0.5 size-3 shrink-0" />
            <span className="min-w-0 flex-1">{guard.blocked}</span>
            {guard.needsModel && (
              <button
                type="button"
                onClick={() => onCommand("model")}
                className="shrink-0 underline underline-offset-2"
              >
                去配置
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function Popover({
  open,
  onOpenChange,
  trigger,
  children,
  align = "start",
  wide = false,
  triggerClassName,
  disabled = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: React.ReactNode;
  children: React.ReactNode;
  align?: "start" | "end";
  wide?: boolean;
  triggerClassName?: string;
  disabled?: boolean;
}) {
  return (
    <div className="relative">
      <button
        type="button"
        disabled={disabled}
        onClick={() => onOpenChange(!open)}
        className={cn(
          "inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-sm transition-colors hover:bg-accent",
          // Touch targets: 28px is fine with a mouse, not with a thumb.
          "max-sm:px-2.5 max-sm:py-2 max-sm:text-[15px]",
          open && "bg-accent",
          disabled && "cursor-not-allowed opacity-50 hover:bg-transparent",
          triggerClassName,
        )}
      >
        {trigger}
      </button>
      {open && (
        <div
          className={cn(
            "absolute bottom-full z-40 mb-1 overflow-hidden rounded-xl border border-border bg-popover p-1 shadow-lg",
            align === "end" ? "right-0" : "left-0",
            wide ? "w-96" : "min-w-56",
            "max-w-[calc(100vw-1.5rem)]",
          )}
        >
          {children}
        </div>
      )}
    </div>
  );
}

function MenuItem({
  title,
  subtitle,
  icon,
  active,
  onClick,
}: {
  title: string;
  subtitle?: string;
  icon?: React.ReactNode;
  active?: boolean;
  onClick?: () => void;
}) {
  return (
    <Tooltip
      // Repeat the full title because truncation hides the sentence.
      side="left"
      align="start"
      content={
        <span className="flex flex-col gap-1">
          <span className="font-medium text-foreground">{title}</span>
          {subtitle && (
            <span className="text-muted-foreground">{subtitle}</span>
          )}
        </span>
      }
    >
      <button
        type="button"
        onClick={onClick}
        className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-accent max-sm:px-3 max-sm:py-2.5"
      >
        {icon && (
          <span className="mt-0.5 shrink-0 text-muted-foreground">{icon}</span>
        )}
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1 text-sm max-sm:text-[15px]">
            {title}
            {active && <CheckIcon className="size-3.5 text-primary" />}
          </span>
          {subtitle && (
            <span className="mt-0.5 block truncate text-xs text-muted-foreground max-sm:text-[13px]">
              {subtitle}
            </span>
          )}
        </span>
      </button>
    </Tooltip>
  );
}
