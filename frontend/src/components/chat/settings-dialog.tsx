import { useCallback, useEffect, useState } from "react";
import {
  ArrowLeftIcon,
  BotIcon,
  BoxesIcon,
  BookOpenIcon,
  BrainIcon,
  CableIcon,
  FolderIcon,
  KeyboardIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  WrenchIcon,
  Settings2Icon,
  Loader2Icon,
} from "lucide-react";
import { toast } from "sonner";

import { AgentEditor } from "@/components/chat/agent-editor";
import { BehaviourPanel } from "@/components/chat/behaviour-panel";
import { CoreConfigEditor } from "@/components/chat/core-config-editor";
import { PluginPanel } from "@/components/chat/plugin-panel";
import { ProviderPanel } from "@/components/chat/provider-panel";
import { ToolPool } from "@/components/chat/tool-pool";
import { WorkspacePanel } from "@/components/chat/workspace-panel";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogClose,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { MCPPanel } from "./mcp-panel";
import {
  api,
  type AgentPreset,
  type AppSettings,
  type MCPSource,
  type ModelOption,
  type Provider,
  type Skill,
  type ToolCatalogEntry,
  type WorkflowSpec,
  type Workspace,
} from "@/lib/api";
import { cn } from "@/lib/utils";

export type SettingsTab =
  | "providers"
  | "agents"
  | "workspaces"
  | "behaviour"
  | "context"
  | "shortcuts"
  | "tools"
  | "core"
  | "skills"
  | "mcp"
  | "plugins";

const sections = [
  [
    "providers",
    "模型与服务商",
    BoxesIcon,
    "添加服务商，管理模型、密钥与回退。",
  ],
  ["agents", "Agent 预设", BotIcon, "设置指令、工作流和预设可使用的工具。"],
  [
    "behaviour",
    "Agent 行为",
    SlidersHorizontalIcon,
    "控制每回合预算、超限处理和请求重试。",
  ],
  [
    "context",
    "上下文与记忆",
    BrainIcon,
    "选择历史消息的保留方式，平衡上下文容量与请求成本。",
  ],
  [
    "tools",
    "工具与权限",
    WrenchIcon,
    "管理工具执行时限和可用工具。会话权限与预设仍会限制实际调用。",
  ],
  [
    "mcp",
    "MCP 服务",
    CableIcon,
    "连接全局或项目专用的工具服务，仅在完全访问模式下可用。",
  ],
  [
    "skills",
    "技能",
    BookOpenIcon,
    "项目技能优先于用户技能。启用后，技能说明将加入系统提示词。",
  ],
  ["plugins", "插件", SparklesIcon, "管理已安装的扩展及其配置。"],
  ["workspaces", "工作区", FolderIcon, "注册或切换本地项目目录。"],
  [
    "shortcuts",
    "快捷键",
    KeyboardIcon,
    "在 macOS 上用 ⌘ 代替 Ctrl，使用 Option 代替 Alt。",
  ],
  ["core", "高级", Settings2Icon, "调整 AmritaCore 请求参数和兼容性选项。"],
] as const;

const shortcuts = [
  ["命令面板", "Ctrl + K"],
  ["打开设置", "Ctrl + ,"],
  ["新建会话", "Ctrl + Alt + N"],
  ["切换侧栏（非编辑区）", "Ctrl + B"],
  ["切换终端", "Ctrl + `"],
  ["关闭详情或设置", "Esc"],
  ["发送消息，忙碌时加入队列", "Enter"],
  ["立即插话", "Ctrl + Enter"],
  ["换行", "Shift + Enter"],
];

/**
 * faskill's own knobs, which the app used to leave at library defaults.
 *
 * They are not per-skill settings: the timeout applies to every script a skill
 * runs, and the cache size decides how many parsed SKILL.md files are kept in
 * memory before re-reading.
 */
function FaskillOptions({
  settings,
  onSaved,
}: {
  settings: AppSettings;
  onSaved: (settings: AppSettings) => void;
}) {
  const [scriptTimeout, setScriptTimeout] = useState(
    String(settings.skill_script_timeout ?? 30),
  );
  const [cacheSize, setCacheSize] = useState(
    String(settings.skill_cache_size ?? 100),
  );
  const [manifest, setManifest] = useState(
    settings.skill_plugin_manifest ?? ".claude-plugin/plugin.json",
  );
  const [saving, setSaving] = useState(false);

  const save = async () => {
    const timeout = Number(scriptTimeout);
    const size = Number(cacheSize);
    if (
      !Number.isFinite(timeout) ||
      timeout < 1 ||
      !Number.isFinite(size) ||
      size < 1
    ) {
      toast.error("脚本超时和缓存数量都要是正整数");
      return;
    }
    setSaving(true);
    try {
      const saved = await api.patchSettings({
        skill_script_timeout: Math.round(timeout),
        skill_cache_size: Math.round(size),
        skill_plugin_manifest: manifest.trim() || ".claude-plugin/plugin.json",
      });
      onSaved(saved);
      toast.success("技能选项已保存");
    } catch (error) {
      toast.error(`保存失败：${String(error).replace(/^Error:\s*/, "")}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-dashed border-border px-3 py-2">
      <span className="text-xs font-medium">faskill 选项</span>
      <div className="grid gap-2 sm:grid-cols-3">
        <div className="flex flex-col gap-1">
          <Label htmlFor="skill-timeout" className="text-[11px]">
            脚本超时（秒）
          </Label>
          <Input
            id="skill-timeout"
            type="number"
            min={1}
            value={scriptTimeout}
            disabled={saving}
            onChange={(event) => setScriptTimeout(event.target.value)}
            className="h-7 text-xs"
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="skill-cache" className="text-[11px]">
            技能缓存条数
          </Label>
          <Input
            id="skill-cache"
            type="number"
            min={1}
            value={cacheSize}
            disabled={saving}
            onChange={(event) => setCacheSize(event.target.value)}
            className="h-7 text-xs"
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor="skill-manifest" className="text-[11px]">
            插件清单文件名
          </Label>
          <Input
            id="skill-manifest"
            value={manifest}
            disabled={saving}
            onChange={(event) => setManifest(event.target.value)}
            className="h-7 font-mono text-xs"
          />
        </div>
      </div>
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] text-muted-foreground">
          改动在下一次技能发现时生效。
        </span>
        <Button
          size="sm"
          variant="outline"
          disabled={saving}
          onClick={() => void save()}
        >
          保存
        </Button>
      </div>
    </div>
  );
}

export function SettingsDialog({
  open,
  onOpenChange,
  tab = "providers",
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Which tab to show when the dialog opens. */
  tab?: SettingsTab;
}) {
  const [activeTab, setActiveTab] = useState<SettingsTab>(tab);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [providers, setProviders] = useState<Provider[]>([]);
  // What the backend says the installed core can speak; the form renders this.
  const [protocols, setProtocols] = useState<string[]>([]);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [activeModel, setActiveModel] = useState<string | null>(null);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [skillDirs, setSkillDirs] = useState<string[]>([]);

  const [agents, setAgents] = useState<AgentPreset[]>([]);
  const [workflows, setWorkflows] = useState<WorkflowSpec[]>([]);
  const [workspaceList, setWorkspaceList] = useState<Workspace[]>([]);
  const [activeWorkspace, setActiveWorkspace] = useState<string | null>(null);
  const [toolCatalog, setToolCatalog] = useState<ToolCatalogEntry[]>([]);
  const [mcpSources, setMcpSources] = useState<MCPSource[]>([]);
  const [loading, setLoading] = useState(false);
  const [, title, , description] =
    sections.find(([name]) => name === activeTab) ?? sections[0];

  // Select the requested tab on every dialog open.
  useEffect(() => {
    if (open) setActiveTab(tab);
  }, [open, tab]);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const [loadedSettings, providerList, skillList, agentList, wsList] =
        await Promise.all([
          api.getSettings(),
          api.listProviders(),
          api.listSkills(),
          api.listAgents(),
          api.listWorkspaces(),
        ]);
      setSettings(loadedSettings);
      setProviders(providerList.providers);
      setModels(providerList.models);
      // An older backend omits the field; the form must still render.
      setProtocols(providerList.protocols ?? []);
      setActiveModel(providerList.active);
      setSkills(skillList.skills);
      setSkillDirs(skillList.directories);
      setWorkspaceList(wsList.workspaces);
      setActiveWorkspace(wsList.active);
      // Add the built-in fallback only when the agent list omits it.
      setAgents(
        agentList.agents.some((agent) => agent.name === agentList.builtin.name)
          ? agentList.agents
          : [agentList.builtin, ...agentList.agents],
      );
      setWorkflows(agentList.workflows);
      setToolCatalog(agentList.tools);
      setMcpSources(agentList.mcp);
    } catch (error) {
      toast.error(`加载设置失败：${String(error)}`);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) void reload();
  }, [open, reload]);

  const toggleSkill = async (name: string, enabled: boolean) => {
    if (!settings) return;
    const current =
      settings.enabled_skills === null
        ? skills.map((skill) => skill.name)
        : [...settings.enabled_skills];
    const next = enabled
      ? [...current, name]
      : current.filter((item) => item !== name);
    try {
      setSettings(await api.patchSettings({ enabled_skills: next }));
    } catch (error) {
      toast.error(`修改技能失败：${String(error)}`);
    }
  };

  const skillEnabled = (name: string) =>
    settings?.enabled_skills === null ||
    settings?.enabled_skills.includes(name);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showClose={false}
        className="fixed inset-0 top-0 left-0 h-dvh w-full max-w-none translate-x-0 translate-y-0 gap-0 overflow-hidden rounded-none border-0 bg-background p-0 md:flex-row data-[state=open]:animate-none"
      >
        <aside className="flex shrink-0 flex-col border-b border-border bg-muted/30 md:w-52 md:border-r md:border-b-0 lg:w-60">
          <div className="flex items-center justify-between gap-2 p-3 md:flex-col md:items-start md:p-5">
            <DialogClose asChild>
              <Button size="sm" variant="ghost">
                <ArrowLeftIcon />
                返回对话
              </Button>
            </DialogClose>
            <DialogTitle className="sr-only md:not-sr-only md:px-2 md:pt-3 md:text-lg">
              设置
            </DialogTitle>
            <select
              aria-label="设置分类"
              value={activeTab}
              className="min-w-0 rounded-md border bg-background px-3 py-2 text-sm md:hidden"
              onChange={(event) =>
                setActiveTab(event.target.value as SettingsTab)
              }
            >
              {sections.map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </div>
          <nav
            aria-label="设置分类"
            className="hidden min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-3 pb-4 md:flex"
          >
            {sections.map(([id, label, Icon]) => (
              <button
                type="button"
                key={id}
                aria-current={activeTab === id ? "page" : undefined}
                onClick={() => setActiveTab(id)}
                className={cn(
                  "flex items-center gap-3 rounded-lg px-3 py-2 text-left text-sm transition-colors hover:bg-muted",
                  activeTab === id
                    ? "bg-primary/10 font-medium text-primary"
                    : "text-muted-foreground hover:text-foreground",
                  (id === "tools" || id === "workspaces") && "mt-4",
                )}
              >
                <Icon className="size-4" />
                {label}
              </button>
            ))}
          </nav>
        </aside>
        <section className="flex min-h-0 min-w-0 flex-1 flex-col">
          <header className="border-b px-4 py-4 md:px-8 md:py-6">
            <h2 className="text-lg font-semibold">{title}</h2>
            <DialogDescription className="mt-1 text-xs leading-relaxed">
              {description}
            </DialogDescription>
          </header>
          <div
            key={activeTab}
            className={cn(
              "min-h-0 flex-1 px-4 py-5 md:px-8 md:py-6",
              activeTab === "agents" ? "overflow-hidden" : "overflow-y-auto",
            )}
          >
            <div
              className={cn(
                "mx-auto flex min-w-0 flex-col gap-5",
                activeTab === "agents"
                  ? "h-full"
                  : activeTab === "providers"
                    ? "max-w-6xl"
                    : "max-w-4xl",
              )}
            >
              {loading && !settings ? (
                <Loader2Icon className="mx-auto size-5 animate-spin" />
              ) : activeTab === "providers" ? (
                <ProviderPanel
                  providers={providers}
                  models={models}
                  protocols={protocols}
                  active={activeModel}
                  onReload={reload}
                />
              ) : activeTab === "agents" ? (
                <AgentEditor
                  agents={agents}
                  workflows={workflows}
                  tools={toolCatalog}
                  mcp={mcpSources}
                  onChanged={() => {
                    void reload();
                  }}
                />
              ) : activeTab === "workspaces" ? (
                <WorkspacePanel
                  workspaces={workspaceList}
                  active={activeWorkspace}
                  onChanged={() => {
                    void reload();
                  }}
                />
              ) : activeTab === "context" ||
                activeTab === "behaviour" ||
                activeTab === "core" ? (
                <CoreConfigEditor
                  page={activeTab}
                  activeModel={models.find(
                    (model) => model.key === activeModel,
                  )}
                >
                  {settings && activeTab !== "core" && (
                    <BehaviourPanel
                      section={activeTab}
                      settings={settings}
                      onSaved={setSettings}
                    />
                  )}
                </CoreConfigEditor>
              ) : activeTab === "tools" ? (
                <>
                  {settings && (
                    <BehaviourPanel
                      section="tools"
                      settings={settings}
                      onSaved={setSettings}
                    />
                  )}
                  <ToolPool onSaved={() => void reload()} />
                </>
              ) : activeTab === "shortcuts" ? (
                <dl className="divide-y">
                  {shortcuts.map(([label, key]) => (
                    <div
                      key={label}
                      className="flex items-center justify-between gap-3 py-4 text-sm"
                    >
                      <dt>{label}</dt>
                      <dd>
                        <kbd className="whitespace-nowrap rounded border bg-muted px-2 py-1 text-xs">
                          {key}
                        </kbd>
                      </dd>
                    </div>
                  ))}
                </dl>
              ) : activeTab === "skills" ? (
                <>
                  {settings && (
                    <FaskillOptions settings={settings} onSaved={setSettings} />
                  )}
                  <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                    <p>技能目录（工作区优先）：</p>
                    {skillDirs.map((dir) => (
                      <code key={dir} className="break-all">
                        {dir}
                      </code>
                    ))}
                  </div>
                  {skills.map((skill) => (
                    <div
                      key={skill.name}
                      className="flex items-start justify-between gap-3 rounded-lg border border-border px-3 py-2"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 text-sm font-medium">
                          {skill.name}
                          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                            {skill.scope === "workspace" ? "工作区" : "用户"}
                          </span>
                        </div>
                        <div className="text-xs text-muted-foreground">
                          {skill.description}
                        </div>
                      </div>
                      <Switch
                        checked={skillEnabled(skill.name)}
                        title={
                          skillEnabled(skill.name)
                            ? `关闭 ${skill.name}：它的说明不再注入到系统提示词`
                            : `启用 ${skill.name}：把它的说明注入到系统提示词`
                        }
                        onCheckedChange={(checked) =>
                          toggleSkill(skill.name, checked)
                        }
                      />
                    </div>
                  ))}
                  {skills.length === 0 && (
                    <p className="text-sm text-muted-foreground">
                      还没有发现技能
                    </p>
                  )}
                </>
              ) : activeTab === "mcp" ? (
                <MCPPanel
                  workspaces={workspaceList}
                  activeWorkspace={activeWorkspace}
                  onChanged={reload}
                />
              ) : (
                <PluginPanel
                  debug={settings?.debug ?? false}
                  onDebugChange={async (value) => {
                    const saved = await api.patchSettings({ debug: value });
                    setSettings(saved);
                    toast.success(
                      value ? "已开启开发者模式" : "已关闭开发者模式",
                    );
                  }}
                />
              )}
            </div>
          </div>
        </section>
      </DialogContent>
    </Dialog>
  );
}
