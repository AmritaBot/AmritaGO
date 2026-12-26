/**
 * Provider and model management.
 *
 * The form is split into two steps on purpose: a provider (endpoint + key) is
 * shared, a model (id + limits) is added to it. That mirrors how these services
 * actually work and removes the old "preset: auto" trap, where a wrong base
 * URL silently produced a preset that could never run.
 *
 * The model list is fetched from the endpoint: adapters publish it, so the
 * user picks instead of typing ids. The reply also carries what the endpoint
 * says about each model (context window, image input), and those numbers are
 * used to fill the entry. A gateway that does not implement `/models` is not
 * broken, so a failed fetch still leaves the form typeable.
 */

import { useRef, useState } from "react";
import {
  CheckCircle2Icon,
  CircleAlertIcon,
  CopyIcon,
  Loader2Icon,
  PencilIcon,
  PlusIcon,
  RadarIcon,
  SaveIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { InfoHint } from "@/components/ui/info-hint";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  api,
  type ModelEntry,
  type ModelOption,
  type ProbeModelInfo,
  type Provider,
} from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/utils";

const EMPTY_MODEL: ModelEntry = {
  id: "",
  label: "",
  max_context: null,
  max_output: 28000,
  multimodal: false,
  temperature: 0.7,
  top_p: 0.8,
  thinking: false,
  thinking_effort: null,
  price_in: null,
  price_out: null,
  currency: "USD",
};

interface Draft {
  id: string | null;
  name: string;
  base_url: string;
  protocol: string;
  max_context: number | null;
  max_output: number;
  enabled: boolean;
  api_key: string;
}

/**
 * A blank draft starts on whichever protocol the installed core offers first.
 *
 * The form is rendered from the backend's list, so defaulting to a fixed name
 * here would hand a new provider a protocol that may not be registered.
 */
function emptyDraft(protocols: string[]): Draft {
  return {
    id: null,
    name: "",
    base_url: "",
    protocol: protocols[0] ?? "",
    max_context: null,
    max_output: 28000,
    enabled: true,
    api_key: "",
  };
}

function providerToDraft(provider: Provider): Draft {
  return {
    id: provider.id,
    name: provider.name,
    base_url: provider.base_url,
    protocol: provider.protocol,
    max_context: provider.max_context,
    max_output: provider.max_output,
    enabled: provider.enabled,
    api_key: "",
  };
}

export function ProviderPanel({
  providers,
  models,
  protocols,
  active,
  onReload,
}: {
  providers: Provider[];
  models: ModelOption[];
  /** Protocols the installed AmritaCore registers; the backend is the source. */
  protocols: string[];
  active: string | null;
  onReload: () => Promise<void>;
}) {
  // No local draft means follow the first saved provider, including on async
  // initial load. Only an explicit draft with a null id means creation.
  const [localDraft, setLocalDraft] = useState<Draft | null>(null);
  const selected = localDraft ? localDraft.id : (providers[0]?.id ?? null);
  const provider = providers.find((item) => item.id === selected);
  const baseline = provider ? providerToDraft(provider) : emptyDraft(protocols);
  const draft = localDraft ?? baseline;
  const creating = selected === null;
  const dirty = (Object.keys(baseline) as (keyof Draft)[]).some(
    (key) => baseline[key] !== draft[key],
  );
  const setDraft = (update: (prev: Draft) => Draft) =>
    setLocalDraft((prev) => update(prev ?? baseline));
  const previousId = useRef<string | null>(null);
  const probeVersion = useRef(0);
  const [modelDraft, setModelDraft] = useState<ModelEntry>(EMPTY_MODEL);
  // The id of the entry being edited, or null while adding a new one.
  const [editingModel, setEditingModel] = useState<string | null>(null);
  const [probed, setProbed] = useState<ProbeModelInfo[]>([]);
  const [probing, setProbing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [changingModel, setChangingModel] = useState(false);
  const busy = saving || changingModel;
  const [switchTo, setSwitchTo] = useState<Provider | null | undefined>();
  const [probeError, setProbeError] = useState<string | null>(null);
  // The delete button only opens the dialog; nothing is destroyed on one click.
  const [confirmDelete, setConfirmDelete] = useState(false);

  const selectProvider = (target: Provider | null) => {
    if (!target) previousId.current = selected;
    setLocalDraft(target ? providerToDraft(target) : emptyDraft(protocols));
    setModelDraft(EMPTY_MODEL);
    setEditingModel(null);
    probeVersion.current++;
    setProbing(false);
    setProbed([]);
    setProbeError(null);
  };

  const requestSwitch = (target: Provider | null) => {
    if (target?.id === selected) return;
    if (dirty) setSwitchTo(target);
    else selectProvider(target);
  };

  /**
   * Existing providers keep their stored protocol even when the installed core
   * no longer registers it: the value is still saved, so the field has to show
   * it rather than fall back to something else. A new provider only ever picks
   * from what the backend reports.
   */
  const protocolOptions =
    draft.id !== null && draft.protocol && !protocols.includes(draft.protocol)
      ? [...protocols, draft.protocol]
      : protocols;
  // An empty list means no adapter is registered; say so instead of an empty select.
  const noProtocols = protocols.length === 0;

  /**
   * Ask the saved provider which models it serves.
   *
   * `quiet` is for the automatic fetch after a save: a gateway without
   * `/models` is not an error the user needs a toast about, it just means
   * the list has to be typed in by hand.
   */
  const runProbe = async (
    providerId: string,
    baseUrl?: string,
    protocol?: string,
    quiet = false,
  ) => {
    const version = ++probeVersion.current;
    setProbing(true);
    setProbeError(null);
    try {
      const result = await api.probeProvider(providerId, baseUrl, protocol);
      if (version !== probeVersion.current) return;
      if (!result.ok) {
        setProbed([]);
        if (!quiet) setProbeError(result.error ?? "获取模型列表失败");
        return;
      }
      setProbed(result.details ?? result.models.map((id) => ({ id })));
      if (result.models.length === 0) {
        if (!quiet) setProbeError("接口返回空列表，可手动填写模型 ID。");
      } else if (!quiet) {
        toast.success(
          `发现 ${result.models.length} 个模型${result.latency_ms ? `（${result.latency_ms} ms）` : ""}`,
        );
      }
    } catch (error) {
      if (!quiet && version === probeVersion.current)
        setProbeError(String(error).replace(/^Error:\s*/, ""));
    } finally {
      if (version === probeVersion.current) setProbing(false);
    }
  };

  const probe = () => {
    // Fetching needs a saved provider so its server-side key stays in the browser's blind spot.
    if (!draft.id) {
      toast.error("先保存 Provider，再获取模型列表");
      return;
    }
    void runProbe(draft.id, draft.base_url || undefined, draft.protocol);
  };

  const saveProvider = async () => {
    if (saving || (!creating && !provider)) return;
    if (!draft.name.trim()) {
      toast.error("先填一个名称");
      return;
    }
    if (!/^https?:\/\//.test(draft.base_url.trim())) {
      toast.error("Base URL 必须以 http:// 或 https:// 开头");
      return;
    }
    if (!draft.protocol) {
      toast.error("当前安装的 AmritaCore 没有可用的模型协议适配器");
      return;
    }
    setSaving(true);
    try {
      const saved = await api.saveProvider({
        id: draft.id,
        name: draft.name.trim(),
        base_url: draft.base_url.trim(),
        protocol: draft.protocol,
        max_context: draft.max_context,
        max_output: draft.max_output,
        enabled: draft.enabled,
        api_key: draft.api_key ? draft.api_key : undefined,
        models: provider?.models ?? [],
      });
      setLocalDraft(providerToDraft(saved));
      setProbed([]);
      toast.success(creating ? "Provider 已创建" : "更改已保存");
      // Fetch right away: the list is the normal way to add a model now.
      void runProbe(saved.id, saved.base_url, saved.protocol, true);
      await onReload();
    } catch (error) {
      toast.error(String(error).replace(/^Error:\s*/, ""));
    } finally {
      setSaving(false);
    }
  };

  const addModel = async (entry?: ProbeModelInfo) => {
    const id = (entry?.id ?? modelDraft.id).trim();
    if (!selected) {
      toast.error("先保存 Provider");
      return;
    }
    if (!id) {
      toast.error("模型 ID 不能为空");
      return;
    }
    setChangingModel(true);
    setLocalDraft(draft);
    try {
      await api.addProviderModel(selected, {
        ...modelDraft,
        id,
        // What the endpoint reported wins over an empty form field.
        max_context: entry?.max_context ?? modelDraft.max_context,
        max_output: entry?.max_output ?? modelDraft.max_output,
        multimodal: entry?.multimodal ?? modelDraft.multimodal,
      });
      setModelDraft(EMPTY_MODEL);
      setEditingModel(null);
      await onReload();
      toast.success(`已添加 ${id}`);
    } catch (error) {
      toast.error(String(error).replace(/^Error:\s*/, ""));
    } finally {
      setChangingModel(false);
    }
  };

  /** Load one stored entry into the form so its fields can be corrected. */
  const beginEditModel = (entry: ModelEntry) => {
    setEditingModel(entry.id);
    setModelDraft({ ...entry });
  };

  const cancelEditModel = () => {
    setEditingModel(null);
    setModelDraft(EMPTY_MODEL);
  };

  /** The form saves whichever it is showing: a new entry, or the edited one. */
  const saveModel = async () => {
    if (!selected) {
      toast.error("先保存 Provider");
      return;
    }
    if (editingModel === null) {
      await addModel();
      return;
    }
    setChangingModel(true);
    setLocalDraft(draft);
    try {
      await api.updateProviderModel(selected, {
        ...modelDraft,
        id: editingModel,
      });
      setModelDraft(EMPTY_MODEL);
      setEditingModel(null);
      await onReload();
      toast.success(`已保存 ${editingModel}`);
    } catch (error) {
      toast.error(String(error).replace(/^Error:\s*/, ""));
    } finally {
      setChangingModel(false);
    }
  };

  const removeModel = async (modelId: string) => {
    if (!selected) return;
    setChangingModel(true);
    setLocalDraft(draft);
    try {
      await api.removeProviderModel(selected, modelId);
      if (editingModel === modelId) cancelEditModel();
      await onReload();
    } catch (error) {
      toast.error(String(error).replace(/^Error:\s*/, ""));
    } finally {
      setChangingModel(false);
    }
  };

  const removeProvider = async () => {
    if (!selected) return;
    setSaving(true);
    try {
      await api.deleteProvider(selected);
      selectProvider(providers.find((item) => item.id !== selected) ?? null);
      await onReload();
    } catch (error) {
      toast.error(String(error).replace(/^Error:\s*/, ""));
    } finally {
      setSaving(false);
    }
  };

  const activate = async (key: string) => {
    try {
      await api.activateModel(key);
      await onReload();
      toast.success("已设为默认模型");
    } catch (error) {
      toast.error(String(error).replace(/^Error:\s*/, ""));
    }
  };

  return (
    <div className="flex min-h-[24rem] flex-col gap-4 sm:flex-row">
      <div className="flex shrink-0 flex-col gap-1 sm:w-48">
        <Button
          variant={creating ? "secondary" : "outline"}
          size="sm"
          className="mb-1"
          aria-pressed={creating}
          disabled={creating || busy}
          onClick={() => requestSwitch(null)}
        >
          <PlusIcon />
          新建 Provider
        </Button>
        <div className="flex gap-1 overflow-x-auto sm:flex-col">
          {providers.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-pressed={selected === item.id}
              disabled={busy}
              onClick={() => requestSwitch(item)}
              className={cn(
                "flex min-w-0 shrink-0 flex-col gap-0.5 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-accent max-sm:max-w-44",
                selected === item.id && "bg-accent",
              )}
            >
              <span className="flex items-center gap-1.5 truncate">
                {item.enabled ? (
                  <CheckCircle2Icon className="size-3 rotate-0 text-emerald-500" />
                ) : (
                  <CircleAlertIcon className="size-3 text-muted-foreground" />
                )}
                {item.name}
              </span>
              <span className="truncate text-[11px] text-muted-foreground">
                {item.models.length} 个模型
                {item.has_api_key ? "" : " · 无密钥"}
              </span>{" "}
            </button>
          ))}
        </div>
      </div>

      <fieldset disabled={busy} className="flex min-w-0 flex-1 flex-col gap-3">
        <div className="flex flex-col gap-1 border-b border-border pb-3" aria-live="polite">
          <h3 className="flex min-w-0 items-center gap-2 text-sm font-semibold">
            {creating ? <PlusIcon className="size-4" /> : <PencilIcon className="size-4" />}
            {creating ? "创建 Provider" : "编辑 Provider"}
            {!creating && <span className="min-w-0 truncate text-muted-foreground">{provider?.name ?? draft.name}</span>}
          </h3>
          {creating && (
            <p className="text-xs text-muted-foreground">先创建 Provider，再获取或手动添加模型。</p>
          )}
        </div>
        <div className="grid grid-cols-2 gap-2">
          <div className="col-span-2 flex flex-col gap-1">
            <Label htmlFor="pv-name" className="text-xs">
              名称
            </Label>
            <Input
              id="pv-name"
              value={draft.name}
              onChange={(event) =>
                setDraft((prev) => ({ ...prev, name: event.target.value }))
              }
              placeholder="自定义名称"
              className="h-8 text-xs"
            />
          </div>
          <div className="col-span-2 flex flex-col gap-1">
            <Label htmlFor="pv-url" className="text-xs">
              Base URL
            </Label>
            <Input
              id="pv-url"
              value={draft.base_url}
              onChange={(event) =>
                setDraft((prev) => ({ ...prev, base_url: event.target.value }))
              }
              placeholder="https://api.example.com/v1"
              className="h-8 font-mono text-xs"
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="pv-key" className="text-xs">
              API Key
            </Label>
            <Input
              id="pv-key"
              type="password"
              value={draft.api_key}
              onChange={(event) =>
                setDraft((prev) => ({ ...prev, api_key: event.target.value }))
              }
              placeholder={
                provider?.has_api_key ? "已保存，留空则不修改" : "sk-..."
              }
              className="h-8 text-xs"
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="pv-proto" className="text-xs">
              协议
            </Label>
            <select
              id="pv-proto"
              value={draft.protocol}
              onChange={(event) =>
                setDraft((prev) => ({ ...prev, protocol: event.target.value }))
              }
              disabled={noProtocols}
              className="h-8 rounded-md border border-border bg-background px-2 text-xs outline-none"
            >
              {protocolOptions.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
            {noProtocols && (
              <p className="text-xs text-muted-foreground">
                当前安装的 AmritaCore 没有注册任何模型协议，无法保存 Provider。
              </p>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            onClick={saveProvider}
            disabled={busy || noProtocols || (!creating && (!provider || !dirty))}
          >
            {saving ? (
              <Loader2Icon className="size-3.5 animate-spin" />
            ) : creating ? (
              <PlusIcon className="size-3.5" />
            ) : (
              <SaveIcon className="size-3.5" />
            )}
            {creating ? "创建 Provider" : "保存更改"}
          </Button>
          {creating && providers.length > 0 && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => selectProvider(
                providers.find((item) => item.id === previousId.current) ?? providers[0],
              )}
            >
              取消新建
            </Button>
          )}
          {!creating && dirty && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setLocalDraft(provider ? providerToDraft(provider) : null)}
            >
              放弃修改
            </Button>
          )}
          {provider && (
            <Button
              size="sm"
              variant="outline"
              onClick={probe}
              // Probe only after saving; credentials stay server-side.
              disabled={probing || dirty}
              title={dirty ? "请先保存连接设置，再获取模型列表。" : "读取端点提供的模型列表"}
            >
              {probing ? (
                <Loader2Icon className="size-3.5 animate-spin" />
              ) : (
                <RadarIcon className="size-3.5" />
              )}
              获取模型列表
            </Button>
          )}
          {provider && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2Icon className="size-3.5" />
              删除
            </Button>
          )}
          <div className="ml-auto flex items-center gap-2">
            <Label
              htmlFor="pv-enabled"
              className="text-xs text-muted-foreground"
            >
              启用
            </Label>
            <Switch
              id="pv-enabled"
              checked={draft.enabled}
              title="停用后这个 Provider 的模型不会出现在模型下拉里"
              onCheckedChange={(value) =>
                setDraft((prev) => ({ ...prev, enabled: value }))
              }
            />
          </div>
        </div>

        {probeError && (
          <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/5 px-2 py-1.5 text-[11px] text-amber-700 dark:text-amber-400">
            <CircleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
            <span className="min-w-0 break-all">{probeError}</span>
          </div>
        )}

        {provider && !provider.has_api_key && (
          <p className="rounded-md border border-amber-500/40 bg-amber-500/5 px-2.5 py-1.5 text-[11px] text-amber-700 dark:text-amber-400">
            未保存 API Key，请求将以无认证头发出。
          </p>
        )}

        {provider && !dirty && probed.length > 0 && (
          <div className="flex flex-col gap-1 rounded-md border border-border p-2">
            <span className="text-[11px] text-muted-foreground">
              端点报告的模型（点击加入，上下文等元数据一并带入）：
            </span>
            <div className="flex max-h-32 flex-wrap gap-1 overflow-y-auto">
              {probed.map((item) => {
                const exists = provider?.models.some(
                  (entry) => entry.id === item.id,
                );
                return (
                  <button
                    key={item.id}
                    type="button"
                    disabled={exists || !selected}
                    onClick={() => addModel(item)}
                    title={item.label || item.id}
                    className={cn(
                      "flex items-center gap-1 rounded border border-border px-1.5 py-0.5 font-mono text-[11px] transition-colors",
                      exists ? "cursor-default opacity-40" : "hover:bg-accent",
                      !selected && "cursor-not-allowed opacity-40",
                    )}
                  >
                    {item.id}
                    {item.max_context ? (
                      <span className="text-[10px] text-muted-foreground">
                        ctx {item.max_context}
                      </span>
                    ) : null}
                    {item.multimodal ? (
                      <span className="text-[10px] text-muted-foreground">
                        图像
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {provider && (
          <div className="flex flex-col gap-2">
            <span className="text-xs font-medium">模型</span>
            <p className="-mt-1 text-[11px] leading-4 text-muted-foreground">
              默认模型用于新会话；当前会话用的模型在输入框处单独选择。
            </p>
            {(provider?.models ?? []).map((entry) => {
              const key = `${provider?.id}::${entry.id}`;
              const isActive = key === active;
              return (
                <div
                  key={entry.id}
                  className="flex items-center gap-2 rounded-md border border-border px-2 py-1.5"
                >
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      <code className="truncate text-xs">{entry.id}</code>
                      {entry.multimodal && (
                        <span className="rounded bg-muted px-1 text-[10px] text-muted-foreground">
                          图像
                        </span>
                      )}
                      {entry.thinking && (
                        <span className="rounded bg-amber-500/10 px-1 text-[10px] text-amber-700 dark:text-amber-400">
                          原生思考
                        </span>
                      )}
                      {isActive && (
                        <span className="rounded bg-primary/10 px-1 text-[10px] text-primary">
                          默认
                        </span>
                      )}
                    </span>
                    <span className="block text-[11px] text-muted-foreground">
                      ctx {entry.max_context ?? "默认窗口"} · out{" "}
                      {entry.max_output}
                      {entry.price_in !== null &&
                        ` · ${entry.price_in}/${entry.price_out} ${entry.currency}`}
                    </span>
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={isActive}
                    onClick={() => activate(key)}
                  >
                    设为默认
                  </Button>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    onClick={() => beginEditModel(entry)}
                    aria-label="编辑模型"
                    title="编辑这个模型的参数"
                  >
                    <PencilIcon className="size-3.5" />
                  </Button>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    onClick={() => removeModel(entry.id)}
                    aria-label="删除模型"
                  >
                    <Trash2Icon className="size-3.5" />
                  </Button>
                </div>
              );
            })}
            {provider && provider.models.length === 0 && (
              <p className="text-[11px] text-muted-foreground">还没有模型。</p>
            )}

            <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
              <span>原生思考按模型开关</span>
              <InfoHint label="原生思考说明">
                请求带上 <code>thinking</code>，服务商真实产生推理 token 并计费，
                同时把 <code>tool_choice</code> 降为 <code>auto</code>。
                <span className="text-amber-700 dark:text-amber-400">
                  模型不支持会报错
                </span>
                。与「核心配置」里的 reasoning 无关。
              </InfoHint>
            </div>

            <div className="grid grid-cols-4 gap-2 rounded-md border border-dashed border-border p-2">
              <div className="col-span-2 flex flex-col gap-1">
                <Label htmlFor="m-id" className="text-[11px]">
                  {editingModel ? "正在编辑" : "模型 ID"}
                </Label>
                <Input
                  id="m-id"
                  value={editingModel ?? modelDraft.id}
                  disabled={editingModel !== null}
                  onChange={(event) =>
                    setModelDraft((prev) => ({ ...prev, id: event.target.value }))
                  }
                  placeholder="从上方列表选，或填服务商提供的 ID"
                  className="h-7 font-mono text-xs"
                />
              </div>
              <div className="col-span-2 flex flex-col gap-1">
                <Label htmlFor="m-ctx" className="text-[11px]">
                  上下文上限
                </Label>
                <Input
                  id="m-ctx"
                  type="number"
                  value={modelDraft.max_context ?? ""}
                  onChange={(event) =>
                    setModelDraft((prev) => ({
                      ...prev,
                      max_context: event.target.value
                        ? Number(event.target.value)
                        : null,
                    }))
                  }
                  placeholder="留空用默认"
                  className="h-7 text-xs"
                />
              </div>
              <div className="col-span-2 flex flex-col gap-1">
                <Label htmlFor="m-out" className="text-[11px]">
                  最大输出
                </Label>
                <Input
                  id="m-out"
                  type="number"
                  value={modelDraft.max_output}
                  onChange={(event) =>
                    setModelDraft((prev) => ({
                      ...prev,
                      max_output: Number(event.target.value),
                    }))
                  }
                  className="h-7 text-xs"
                />
              </div>
              <div className="col-span-4 flex items-end justify-between gap-2">
                <div className="flex flex-wrap items-center gap-3">
                  <div className="flex items-center gap-1.5">
                    <Switch
                      id="m-mm"
                      checked={modelDraft.multimodal}
                      title="这个模型能接受图片输入；关闭后图片附件会被拒绝"
                      onCheckedChange={(value) =>
                        setModelDraft((prev) => ({ ...prev, multimodal: value }))
                      }
                    />
                    <Label htmlFor="m-mm" className="text-[11px]">
                      支持图像
                    </Label>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Switch
                      id="m-thinking"
                      checked={modelDraft.thinking}
                      title="请求服务商的思考通道；不支持的模型会报错"
                      onCheckedChange={(value) =>
                        setModelDraft((prev) => ({ ...prev, thinking: value }))
                      }
                    />
                    <Label htmlFor="m-thinking" className="text-[11px]">
                      原生思考
                    </Label>
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  {editingModel !== null && (
                    <Button size="sm" variant="ghost" onClick={cancelEditModel}>
                      <XIcon />
                      取消
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void saveModel()}
                    disabled={!selected}
                  >
                    {editingModel === null ? <PlusIcon /> : <SaveIcon />}
                    {editingModel === null ? "添加" : "保存修改"}
                  </Button>
                </div>
              </div>
            </div>
          </div>
        )}

        {provider && models.length > 0 && (
          <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <span>已配置 {models.length} 个可切换模型；</span>
            <CopyKeyButton value={active ?? ""} />
            <code className="break-all">{active ?? "未选择"}</code>
          </p>
        )}
      </fieldset>

      <ConfirmDialog
        open={switchTo !== undefined}
        onOpenChange={(open) => { if (!open) setSwitchTo(undefined); }}
        title="放弃未保存的更改？"
        description="切换 Provider 后，当前表单中的更改将丢失。"
        confirmLabel="放弃修改"
        onConfirm={() => selectProvider(switchTo ?? null)}
      />
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`删除 Provider「${provider?.name ?? ""}」？`}
        description={
          <>
            它的模型和已保存的密钥会一起删除，无法恢复。
            <br />
            暂时不用的话，关掉「启用」即可。
          </>
        }
        confirmLabel="删除"
        destructive
        onConfirm={() => void removeProvider()}
      />
    </div>
  );
}

/**
 * Copies the active model key. The clipboard API needs a secure context, which
 * `http://127.0.0.1` satisfies but a LAN address (`http://192.168.x.x:8000`)
 * does not, so a plain-textarea fallback keeps the button usable there.
 */
export function CopyKeyButton({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    if (!value) {
      toast.error("还没有选中的模型");
      return;
    }
    if (await copyText(value)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
      toast.success("已复制模型标识", { id: "copy-model-key" });
    } else {
      toast.error("复制失败，请手动选中后复制", { id: "copy-model-key" });
    }
  };

  return (
    <button
      type="button"
      onClick={() => {
        void copy();
      }}
      title="复制模型标识"
      aria-label="复制模型标识"
      className={cn(
        "inline-flex items-center gap-0.5 rounded px-1 py-0.5 transition-colors",
        "hover:bg-accent hover:text-foreground",
        copied && "text-emerald-600 dark:text-emerald-400",
      )}
    >
      {copied ? (
        <CheckCircle2Icon className="size-3" />
      ) : (
        <CopyIcon className="size-3" />
      )}
      <span className="text-[11px]">{copied ? "已复制" : "复制"}</span>
    </button>
  );
}
