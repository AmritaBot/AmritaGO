/** Shared prompt editor, with turn controls kept outside the editable draft. */
import { TurnControls } from "./turn-controls";
import * as RadixPopover from "@radix-ui/react-popover";
import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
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
  ListPlusIcon,
  LockIcon,
  MessageSquareIcon,
  PlusIcon,
  ShieldCheckIcon,
  ShieldIcon,
  ShieldAlertIcon,
  TerminalIcon,
  XIcon,
  ZapIcon,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { useMentionMenu } from "./mention-menu";
import { Tooltip } from "@/components/ui/tooltip";
import type {
  AccessMode,
  InjectCapability,
  ModelOption,
  QueuedPromptHandle,
  Reference,
  StopMode,
} from "@/lib/api";
import type { DraftAttachment } from "@/lib/draft-store";
import { attachmentLabel, safeLabel } from "@/lib/mentions";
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

export type PendingAttachment = DraftAttachment;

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
    description: "只读工作区，禁用 Shell 与外部工具",
    icon: ShieldIcon,
  },
  workspace: {
    label: "工作区内修改",
    description: "仅修改工作区，Shell 隔离运行且无外网",
    icon: ShieldCheckIcon,
  },
  full: {
    label: "完全权限",
    description: "Shell 直接在宿主机运行，允许外部工具",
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

// Stream deltas and draft keystrokes shouldn't rescan every queued message.
const PromptQueue = memo(function PromptQueue({ queued, onRevoke, onPromote }: {
  queued: QueuedPromptHandle[];
  onRevoke: (id: string) => void;
  onPromote: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const listId = useId();
  return (
    <div className="mb-1.5 rounded-xl border border-border bg-muted/40 px-2 py-1 text-xs">
      <button type="button" aria-controls={listId} aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full items-center gap-1.5 rounded-md px-1 py-1.5 text-muted-foreground hover:text-foreground">
        <ListPlusIcon className="size-3.5" />
        <span role="status">待发送 · {queued.length} 条</span>
        <span className="ml-auto">{expanded ? "收起" : "展开"}</span>
        <ChevronDownIcon className={cn("size-3.5", expanded && "rotate-180")} />
      </button>
      <ol id={listId} hidden={!expanded} aria-label="待发送消息" className="max-h-[min(8rem,18dvh)] divide-y divide-border/60 overflow-y-auto overscroll-contain">
        {queued.map(({ id, content, attachments }, index) => {
          const preview = safeLabel(content);
          const names = attachments.map((file) => attachmentLabel(file, true)).join("、");
          return (
            <li key={id} className="flex items-center gap-2 py-0.5 pl-1">
              <span className="tabular-nums text-muted-foreground">{index + 1}.</span>
              <div className="min-w-0 flex-1">
                {preview && <p className="truncate" title={preview}>{preview}</p>}
                {attachments.length > 0 && (
                  <p className="truncate text-[11px] text-muted-foreground" title={names}>
                    {attachments.length} 个附件 · {names}
                  </p>
                )}
              </div>
              <Button
                variant="ghost"
                size="sm"
                className="h-7 gap-1 px-1 text-xs max-sm:h-9"
                onClick={() => onPromote(id)}
                aria-label={`立即插话：第 ${index + 1} 条`}
                title="中断本轮，优先发送这条消息"
              >
                <ZapIcon className="size-3.5" />立即插话
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                className="size-7 text-muted-foreground max-sm:size-9"
                onClick={() => onRevoke(id)}
                aria-label={`撤回第 ${index + 1} 条待发送消息`}
                title="撤回这条消息"
              >
                <XIcon className="size-3.5" />
              </Button>
            </li>
          );
        })}
      </ol>
    </div>
  );
});

export function enterMode(
  busy: boolean,
  editing: boolean,
  keys: Pick<React.KeyboardEvent, "ctrlKey" | "metaKey">,
): StopMode | undefined {
  return busy && !editing && (keys.ctrlKey || keys.metaKey) ? "immediate" : undefined;
}

export function Composer({
  sessionId,
  onReference,
  edit,
  busy,
  stopping,
  queued = [],
  inject,
  value,
  onChange,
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
  uploading = Boolean(guard.blocked && !guard.needsModel),
  onSend,
  onStop,
  runStatus,
  onStopAndClear,
  onRevoke,
  onPromote,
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
}: {
  sessionId?: string;
  onReference?: (item: Reference) => void;
  /** Editing never queues a new prompt or clears the bottom draft. */
  edit?: { saving: boolean; cancel: () => void };
  busy: boolean;
  /** A stop was requested and the turn has not ended yet. */
  stopping?: boolean;
  /** Pending messages in server order; omitted by the inline editor. */
  queued?: QueuedPromptHandle[];
  /** What the running workflow can do about a mid-run message. */
  inject?: InjectCapability | null;
  /**
   * The draft text. It is owned by the parent so it can be saved per session
   * and restored after a switch or a reload; the composer only edits it.
   */
  value: string;
  onChange: (text: string) => void;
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
  uploading?: boolean;
  /**
   * While busy, omitting mode queues without stopping the current turn.
   * Only an explicit interruption passes `immediate`. False keeps the draft.
   */
  onSend: (text: string, mode?: StopMode) => boolean;
  onStop: (mode: StopMode) => void;
  runStatus?: React.ReactNode;
  onStopAndClear?: () => void;
  onRevoke: (id: string) => void;
  onPromote?: (id: string) => void;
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
  const [open, setOpen] = useState<
    "workspace" | "agent" | "permission" | "model" | null
  >(null);
  const [commandIndex, setCommandIndex] = useState(0);
  const effortId = useId();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const mentions = useMentionMenu(sessionId, activeWorkspace, textareaRef, value, onChange, attachments, onReference);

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
    const match = /^\/([a-zA-Z\u4e00-\u9fa5]*)$/.exec(value.trim());
    return match ? match[1].toLowerCase() : null;
  }, [value]);

  const filteredCommands = useMemo(() => {
    if (slashQuery === null) return [];
    return commands.filter(
      (command) =>
        command.name.includes(slashQuery) || command.title.includes(slashQuery),
    );
  }, [commands, slashQuery]);

  useEffect(() => setCommandIndex(0), [slashQuery]);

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
    !uploading &&
    (filteredCommands.length > 0 ||
      (!guard.blocked && (value.trim().length > 0 || attachments.length > 0)));

  // While busy, the primary button queues this draft for the next turn.
  const hasInput = value.trim().length > 0 || attachments.length > 0;
  // Keyboard, palette clicks and both queue buttons share the upload guard.
  const sendDraft = (text: string, mode?: StopMode) => {
    if (edit?.saving) return;
    if (uploading) {
      onCommand("blocked");
      return;
    }
    if (onSend(text, mode) && !edit) onChange("");
  };

  const submit = (mode?: StopMode) => {
    // Handle slash commands before model guards so /help works without a model.
    if (slashQuery !== null && filteredCommands.length > 0) {
      runCommand(filteredCommands[commandIndex] ?? filteredCommands[0], mode);
      return;
    }
    if (!hasInput) return;
    if (guard.blocked) {
      onCommand("blocked");
      return;
    }
    sendDraft(value, busy ? mode : undefined);
  };

  const runCommand = (command: CommandOption, mode?: StopMode) => {
    const { name } = command;
    if (name === "permission" || name === "model" || name === "agent") {
      setOpen(name);
      onChange("");
    } else {
      sendDraft(`/${name}`, busy ? mode : undefined);
    }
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
    <div inert={edit?.saving} className={cn("relative mx-auto w-full max-w-3xl", !edit && "px-3 pb-2 sm:px-4")}>
      {!edit && busy && (
        <TurnControls
          key={`${sessionId}:${queued.map((item) => item.id).join(":")}`}
          stopping={stopping} inject={inject} onStop={onStop}
          onStopAndClear={onStopAndClear} count={queued.length}
        >
          {runStatus}
        </TurnControls>
      )}
      {!edit && queued.length > 0 && onPromote && (
        <PromptQueue queued={queued} onRevoke={onRevoke} onPromote={onPromote} />
      )}
      <div className="relative">
        {slashQuery !== null && filteredCommands.length > 0 && (
          <div className={cn("z-30 mb-2 max-h-56 w-full overflow-y-auto rounded-xl border border-border bg-popover shadow-lg", !edit && "absolute bottom-full left-0")}>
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


        {mentions.menu}
        <InputSurface
          mentionProps={mentions.aria}
          autoFocus={Boolean(edit)}
          rows={edit ? Math.min(12, Math.max(3, value.split("\n").length)) : 1}
          textareaRef={textareaRef}
          uploading={uploading}
          value={value}
          onChange={(event) => {
            onChange(event.target.value);
            if (!(event.nativeEvent as InputEvent).isComposing) mentions.update(event.target);
          }}
          onPaste={onPaste}
          onKeyDown={(event) => {
            if (mentions.onKeyDown(event)) return;
            if (edit && event.key === "Escape") {
              event.preventDefault();
              if (open) setOpen(null);
              else edit.cancel();
              return;
            }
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
              if (!event.repeat) submit(enterMode(busy, Boolean(edit), event));
            }
          }}
          placeholder={busy && !edit
            ? "Enter 排队，Ctrl / ⌘ + Enter 立即插话"
            : "输入消息，@ 引用文件或对话，/ 使用指令"}
          attachments={attachments}
          onRemoveAttachment={onRemoveAttachment}
          onAttach={onAttach}
          models={models}
          activeModel={activeModel}
          modelLabel={activeLabel}
          onSelectModel={onSelectModel}
          modelOpen={open === "model"}
          onModelOpenChange={(value) => setOpen(value ? "model" : null)}
          modelExtra={
            activeEntry ? (
              <div className="mt-1 border-t border-border px-2.5 pt-2 pb-1.5">
                <label
                  htmlFor={effortId}
                  className="text-[11px] text-muted-foreground"
                >
                  思考强度（thinking_effort）
                </label>
                <select
                  id={effortId}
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
            ) : null
          }
          footerStart={
            <>
              <Popover
                open={open === "workspace"}
                onOpenChange={(value) => setOpen(value ? "workspace" : null)}
                trigger={
                  <>
                    <FolderIcon className="size-4" />
                    <span className="max-w-24 truncate @max-xl:sr-only" title={activeWorkspaceName}>{activeWorkspaceName}</span>
                    <ChevronDownIcon className="size-3.5 opacity-60 @max-xl:hidden" />
                  </>
                }
              >
                <SearchableList items={workspaces} label="搜索工作区" text={(item) => `${item.name} ${item.path}`}>
                {(workspace) => (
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
                )}
                </SearchableList>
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
                trigger={
                  <>
                    <TerminalIcon className="size-4" />
                    <span className="max-w-24 truncate @max-lg:sr-only" title={agentLabel}>{agentLabel}</span>
                    <ChevronDownIcon className="size-3.5 opacity-60 @max-xl:hidden" />
                  </>
                }
                wide
              >
                <SearchableList items={agents} label="搜索 Agent" text={(item) => `${item.name} ${item.title} ${item.description}`}>
                {(agent) => (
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
                )}
                </SearchableList>
              </Popover>
            </>
          }
          permissions={
            permissionLocked ? (
              <span
                className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs whitespace-nowrap text-muted-foreground max-sm:h-10 max-sm:text-[13px]"
                title="当前 Agent 预设固定了这个权限级别"
              >
                <PermissionIcon className="size-4" />
                <span className="whitespace-nowrap @max-xl:sr-only">{PERMISSIONS[permission].label}</span>
                <LockIcon className="size-3 opacity-60" />
              </span>
            ) : (
              <Popover
                open={open === "permission"}
                onOpenChange={(value) => setOpen(value ? "permission" : null)}
                trigger={
                  <>
                    <PermissionIcon className="size-4" />
                    <span className="whitespace-nowrap @max-xl:sr-only">{PERMISSIONS[permission].label}</span>
                    <ChevronDownIcon className="size-3.5 opacity-60" />
                  </>
                }
                triggerClassName={cn("shrink-0 text-muted-foreground @max-xl:[&_svg:last-child]:hidden", permission === "full" && "text-destructive")}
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
            )
          }
          footerEnd={
            edit ? (
              <>
                <Button variant="ghost" size="sm" onClick={edit.cancel}>取消</Button>
                <Button size="sm" disabled={!canSend || edit.saving} onClick={() => submit()}>
                  {edit.saving ? "正在保存…" : "保存并重发"}
                </Button>
              </>
            ) : (
              <>
                {busy && hasInput && (
                  <Button
                    size="icon"
                    variant="outline"
                    className="size-8 rounded-full max-sm:size-10"
                    onClick={() => submit("immediate")}
                    disabled={!canSend}
                    aria-label="立即插话"
                    title="立即插话（Ctrl / ⌘ + Enter）：中断本轮，优先发送这条消息"
                  >
                    <ZapIcon className="size-3.5" />
                  </Button>
                )}
                <Button
                  size="icon"
                  className="size-8 rounded-full max-sm:size-10"
                  onClick={() => submit()}
                  disabled={!canSend}
                  aria-label={busy ? "加入发送队列" : "发送"}
                  title={busy ? "加入发送队列（Enter），等待本轮自然结束" : "发送"}
                >
                  {busy ? <ListPlusIcon className="size-4" /> : <ArrowUpIcon className="size-4" />}
                </Button>
              </>
            )
          }
        />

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

/**
 * The input box itself, shared by the composer and the in-place edit form.
 *
 * Both places must read as the same control, so the edit form renders this at
 * a smaller scale instead of imitating it: the rounded card, the "+" that
 * attaches, the model switcher and the primary action keep their order and
 * their proportions. `scale` shrinks the paddings and the type, never the
 * arrangement — a hand-built textarea with its own chips read as a different
 * widget, which is exactly what this replaces.
 */
export function InputSurface({
  mentionProps,
  textareaRef,
  value,
  onChange,
  onKeyDown,
  onPaste,
  placeholder,
  autoFocus = false,
  rows = 1,
  attachments = [],
  onRemoveAttachment,
  onAttach,
  uploading = false,
  models = [],
  activeModel = null,
  modelLabel,
  onSelectModel,
  modelOpen = false,
  onModelOpenChange,
  modelExtra,
  footerStart,
  permissions,
  footerEnd,
  scale = "md",
}: {
  textareaRef?: React.Ref<HTMLTextAreaElement>;
  mentionProps?: ReturnType<typeof useMentionMenu>["aria"];
  value: string;
  onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => void;
  onKeyDown?: (event: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  onPaste?: (event: React.ClipboardEvent<HTMLTextAreaElement>) => void;
  placeholder?: string;
  autoFocus?: boolean;
  rows?: number;
  /** Files already attached to this prompt, shown above the text. */
  attachments?: PendingAttachment[];
  onRemoveAttachment?: (id: string) => void;
  /** Omit to hide the "+" button; the edit form always offers it. */
  onAttach?: (files: File[]) => void;
  uploading?: boolean;
  models?: ModelOption[];
  activeModel?: string | null;
  /** Trigger text; defaults to the active model's label. */
  modelLabel?: string;
  onSelectModel?: (key: string) => void;
  modelOpen?: boolean;
  onModelOpenChange?: (open: boolean) => void;
  /** Extra rows inside the model list, e.g. the composer's thinking effort. */
  modelExtra?: React.ReactNode;
  footerStart?: React.ReactNode;
  permissions?: React.ReactNode;
  footerEnd?: React.ReactNode;
  scale?: "md" | "sm";
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const compact = scale === "sm";
  const activeLabel =
    modelLabel ??
    models.find((item) => item.key === activeModel)?.label ??
    "默认模型";

  return (
    <div
      className={cn(
        "@container relative border border-border bg-card shadow-sm focus-within:border-ring/60",
        compact ? "rounded-xl" : "rounded-2xl",
      )}
    >
      {attachments.length > 0 && (
        <div
          className={cn(
            "flex max-h-[min(7rem,18dvh)] flex-wrap gap-1.5 overflow-y-auto overscroll-contain border-b border-border",
            compact ? "px-2 py-1.5" : "px-3 py-2",
          )}
        >
          {attachments.map((item) => (
            <span
              key={item.id}
              className={cn(
                "group inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/40 py-1 pr-1 pl-2 text-[11px]",
                compact ? "max-w-40" : "max-w-56",
                (item.kind === "session" || item.kind === "file") && "border-primary/25 bg-primary/5 text-primary",
              )}
            >
              {item.kind === "image" ? (
                <ImageIcon className="size-3 shrink-0 text-muted-foreground" />
              ) : item.kind === "session" ? (
                <MessageSquareIcon className="size-3 shrink-0" />
              ) : (
                <FileTextIcon className="size-3 shrink-0 text-muted-foreground" />
              )}
              <span className="truncate" title={attachmentLabel(item, true)}>
                {attachmentLabel(item)}
              </span>
              {onRemoveAttachment && (
                <button
                  type="button"
                  onClick={() => onRemoveAttachment(item.id)}
                  className="rounded p-0.5 text-muted-foreground hover:bg-accent"
                  aria-label={`移除 ${attachmentLabel(item, true)}`}
                >
                  <XIcon className="size-3" />
                </button>
              )}
            </span>
          ))}
        </div>
      )}

      <textarea
        {...mentionProps}
        ref={textareaRef}
        autoFocus={autoFocus}
        value={value}
        onChange={onChange}
        onPaste={onPaste}
        onKeyDown={(event) => {
          // Safari can finish composition before the confirming Enter keydown.
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)
            return;
          onKeyDown?.(event);
        }}
        rows={rows}
        placeholder={placeholder}
        className={cn(
          "block w-full field-sizing-content resize-none bg-transparent outline-none placeholder:text-muted-foreground",
          compact
            ? "max-h-40 min-h-[60px] px-3 pt-2 pb-1.5 text-[13px] leading-5"
            : "max-h-[min(14rem,32dvh)] min-h-[64px] px-4 pt-3 pb-2 text-sm leading-6 max-sm:text-base max-sm:leading-7",
        )}
      />

      <div
        className={cn(
          "flex flex-wrap items-center gap-1",
          compact
            ? "px-1.5 pt-0.5 pb-1.5"
            : "px-2 pt-1 pb-2 max-sm:gap-1.5 max-sm:px-1.5 max-sm:pt-1.5 max-sm:pb-2.5",
        )}
      >
        {onAttach && (
          <>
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
              className={cn(
                "rounded-full",
                compact ? "size-7" : "max-sm:size-10",
              )}
              aria-label="添加附件"
              disabled={uploading}
              onClick={() => fileRef.current?.click()}
            >
              <PlusIcon className={compact ? "size-3.5" : undefined} />
            </Button>
          </>
        )}

        {footerStart}

        <div className="flex min-w-0 flex-1 items-center gap-1">
          <Popover
            open={modelOpen}
            onOpenChange={(value) => onModelOpenChange?.(value)}
            trigger={
              <>
                <span
                  className={cn(
                    "truncate",
                    compact ? "max-w-24" : "max-w-40 max-sm:max-w-24",
                  )}
                  title={activeLabel}
                >
                  {activeLabel}
                </span>
                <ChevronDownIcon className="size-3.5 opacity-60" />
              </>
            }
            align="end"
            triggerClassName="min-w-0 text-muted-foreground"
          >
            {models.length === 0 && (
              <div className="px-3 py-2 text-xs text-muted-foreground">
                还没有模型，去设置里添加
              </div>
            )}
            <SearchableList items={models} label="搜索模型或服务商" text={(item) => `${item.model} ${item.provider} ${item.label}`}>
            {(model) => (
              <MenuItem
                key={model.key}
                active={model.key === activeModel}
                onClick={() => {
                  onSelectModel?.(model.key);
                  onModelOpenChange?.(false);
                }}
                title={model.model}
                subtitle={model.provider}
              />
            )}
            </SearchableList>
            {modelExtra}
          </Popover>
          {permissions}
        </div>
        <div className="ml-auto flex items-center gap-1">{footerEnd}</div>
      </div>
    </div>
  );
}

function SearchableList<T>({ items, text, label, children }: {
  items: T[];
  text: (item: T) => string;
  label: string;
  children: (item: T) => React.ReactNode;
}) {
  const [query, setQuery] = useState("");
  const normalized = query.trim().toLowerCase();
  const matches = normalized
    ? items.filter((item) => text(item).toLowerCase().includes(normalized))
    : items;
  if (!items.length) return null;
  return (
    <>
      {(items.length > 4 || query) && (
        <div className="sticky top-0 z-10 bg-popover p-1">
          <input type="search" aria-label={label} placeholder={label}
            value={query} onChange={(event) => setQuery(event.target.value)}
            className="w-full rounded-lg border border-input bg-transparent px-2 py-1.5 text-sm outline-none focus:border-ring" />
        </div>
      )}
      {matches.map(children)}
      {!matches.length && <p className="p-3 text-xs text-muted-foreground">没有匹配项</p>}
    </>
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
    <RadixPopover.Root open={open} onOpenChange={onOpenChange}>
      <RadixPopover.Trigger
        disabled={disabled}
        className={cn(
          "inline-flex h-8 items-center gap-1 rounded-lg px-1.5 py-1 text-xs transition-colors hover:bg-accent [&_svg]:shrink-0",
          // Touch targets: 28px is fine with a mouse, not with a thumb.
          "max-sm:h-10 @max-lg:px-1",
          open && "bg-accent",
          disabled && "cursor-not-allowed opacity-50 hover:bg-transparent",
          triggerClassName,
        )}
      >
        {trigger}
      </RadixPopover.Trigger>
      <RadixPopover.Portal>
        <RadixPopover.Content
          side="top"
          align={align}
          sideOffset={4}
          collisionPadding={10}
          hideWhenDetached
          className={cn(
            "z-50 max-h-[var(--radix-popover-content-available-height)] max-w-[calc(100vw-20px)] overflow-y-auto overscroll-contain rounded-xl border border-border bg-popover p-1 text-popover-foreground shadow-lg outline-none",
            wide ? "w-96" : "min-w-[min(14rem,calc(100vw-20px))]",
          )}
        >
          {children}
        </RadixPopover.Content>
      </RadixPopover.Portal>
    </RadixPopover.Root>
  );
}

export function MenuItem({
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
