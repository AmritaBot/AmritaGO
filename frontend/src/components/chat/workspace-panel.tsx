/**
 * Workspaces tab: every registered directory, with add / set default / remove.
 *
 * Removing only drops the registry entry: the directory itself and the
 * conversations that point at it stay. The backend's default workspace cannot
 * be removed, so its row offers no button for it.
 */

import { useState } from "react";
import {
  CheckIcon,
  FolderIcon,
  FolderPlusIcon,
  Trash2Icon,
} from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { api, type Workspace } from "@/lib/api";
import { cn } from "@/lib/utils";

export function WorkspacePanel({
  workspaces,
  active,
  onChanged,
}: {
  workspaces: Workspace[];
  active: string | null;
  /** Re-read the list after a change; App also refreshes its context on close. */
  onChanged: () => void;
}) {
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [pendingRemove, setPendingRemove] = useState<Workspace | null>(null);

  const add = async () => {
    const path = draft.trim();
    if (!path) return;
    setBusy(true);
    try {
      const entry = await api.addWorkspace(path);
      await api.activateWorkspace(entry.path);
      setDraft("");
      toast.success(`已添加并切换到 ${entry.name}`);
      onChanged();
    } catch (error) {
      toast.error(`添加失败：${String(error).replace(/^Error:\s*/, "")}`);
    } finally {
      setBusy(false);
    }
  };

  const setDefault = async (workspace: Workspace) => {
    try {
      await api.activateWorkspace(workspace.path);
      toast.success(`${workspace.name} 已设为默认工作区`);
      onChanged();
    } catch (error) {
      toast.error(`操作失败：${String(error).replace(/^Error:\s*/, "")}`);
    }
  };

  const remove = async () => {
    if (pendingRemove === null) return;
    try {
      await api.removeWorkspace(pendingRemove.path);
      if (active === pendingRemove.path) {
        const next = workspaces.find((item) => item.path !== active);
        if (next) await api.activateWorkspace(next.path);
      }
      toast.success(`已移除 ${pendingRemove.name}`);
      setPendingRemove(null);
      onChanged();
    } catch (error) {
      toast.error(`移除失败：${String(error).replace(/^Error:\s*/, "")}`);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <section className="flex flex-col gap-3">
        <div>
          <h3 className="text-sm font-medium">添加工作区</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            填一个本机的目录路径。加进来后会立刻切过去，之后的读写都在这个目录里。
          </p>
        </div>
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void add();
          }}
        >
          <Input
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="例如 C:\projects\my-app"
            aria-label="工作区目录路径"
            className="max-w-md font-mono text-xs"
          />
          <Button type="submit" disabled={busy || draft.trim().length === 0}>
            <FolderPlusIcon />
            添加并切换
          </Button>
        </form>
      </section>

      <section className="flex flex-col gap-2">
        <h3 className="text-sm font-medium">
          已登记的工作区
          <span className="ml-2 font-mono text-xs text-muted-foreground">
            {workspaces.length}
          </span>
        </h3>
        <ul className="flex flex-col gap-1">
          {workspaces.map((workspace, index) => {
            const isDefault = index === 0;
            const isActive = workspace.path === active;
            return (
              <li
                key={workspace.path}
                className={cn(
                  "group flex items-center gap-3 rounded-lg border border-border px-3 py-2",
                  isActive && "bg-accent/40",
                )}
              >
                <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 text-sm">
                    <span className="truncate">{workspace.name}</span>
                    {isActive && (
                      <span className="inline-flex items-center gap-0.5 rounded-md bg-primary/10 px-1.5 py-0.5 text-[10px] text-primary">
                        <CheckIcon className="size-3" />
                        默认
                      </span>
                    )}
                    {isDefault && (
                      <span className="rounded-md border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        内置
                      </span>
                    )}
                  </div>
                  <div
                    className="truncate font-mono text-[11px] text-muted-foreground"
                    title={workspace.path}
                  >
                    {workspace.path}
                  </div>
                </div>
                {!isActive && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => void setDefault(workspace)}
                  >
                    设为默认
                  </Button>
                )}
                {!isDefault && (
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="text-destructive hover:text-destructive"
                    onClick={() => setPendingRemove(workspace)}
                    aria-label={`移除工作区 ${workspace.name}`}
                    title="移除"
                  >
                    <Trash2Icon />
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      </section>

      <ConfirmDialog
        open={pendingRemove !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRemove(null);
        }}
        title={`移除工作区「${pendingRemove?.name ?? ""}」？`}
        description="只从列表里移除，不删除目录，也不影响这个工作区下已有的会话。"
        confirmLabel="移除"
        destructive
        onConfirm={() => void remove()}
      />
    </div>
  );
}
