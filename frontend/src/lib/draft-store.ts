/** Unsent prompts survive a ChatView remount. Only keep drafts in memory when
 * a write is pending or neither browser store can safely hold the content. */
import { clientId } from "./client-id";
import type { PromptAttachment } from "./api";
import { hasSecret } from "./secrets";

export type DraftAttachment = PromptAttachment & { size?: number };

export interface Draft {
  text: string;
  attachments: DraftAttachment[];
}

const PREFIX = "amrita:draft:";
const DEBOUNCE_MS = 100;
const memory = new Map<string, Draft>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
// The shared revision the editor actually read, not the latest storage event.
// A null base means the editor started with an empty draft. A conflict stays
// private to this tab until sent or discarded, even after a reload.
const bases = new Map<string, string | null>();
const PRIVATE = "tab-only";
// ChatView's initial effect echoes the hydrated value. Don't turn it into an
// edit (or two tabs just opening a draft would conflict with each other).
const restored = new WeakMap<DraftAttachment[], { sessionId: string; text: string }>();

function storage(tabOnly = false): Storage | undefined {
  try {
    return tabOnly ? window.sessionStorage : window.localStorage;
  } catch {
    return undefined;
  }
}

function get(key: string, tabOnly = false): string | null {
  try {
    return storage(tabOnly)?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function remove(key: string, tabOnly = false): void {
  try {
    storage(tabOnly)?.removeItem(key);
  } catch {
    // Some browsers disable storage entirely.
  }
}

function put(key: string, raw: string, tabOnly: boolean): boolean {
  try {
    const store = storage(tabOnly);
    if (!store) return false;
    store.setItem(key, raw);
    return true;
  } catch {
    return false;
  }
}

function revision(raw: string | null): string | null {
  // New records start with a short revision. Avoid parsing image data on each
  // flush. Legacy drafts have no revision: compare their original serialization.
  if (raw === null) return null;
  return /^\{"revision":"([a-f0-9-]+)",/.exec(raw)?.[1] ?? raw;
}

export function isPrivateDraft(text: string, attachments: DraftAttachment[] = []): boolean {
  const sensitive = (value: string) => /<pwd\b/i.test(value) || hasSecret(value);
  return sensitive(text) || attachments.some((item) =>
    sensitive(item.name ?? "") || (item.kind === "file" && sensitive(item.path ?? "")));
}

function remember(sessionId: string, draft: Draft): Draft {
  restored.set(draft.attachments, { sessionId, text: draft.text });
  return draft;
}

export function readDraft(sessionId: string): Draft | null {
  const cached = memory.get(sessionId);
  if (cached) return remember(sessionId, cached);
  const key = PREFIX + sessionId;
  const local = get(key, true);
  const raw = local ?? get(key);
  bases.set(sessionId, local === null ? revision(raw) : PRIVATE);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<Draft>;
    if (typeof parsed?.text !== "string") return null;
    const draft = {
      text: parsed.text,
      attachments: Array.isArray(parsed.attachments)
        ? parsed.attachments.filter((item) => item && typeof item.id === "string")
        : [],
    };
    // Migrate credentials saved by previous releases out of browser storage.
    if (isPrivateDraft(draft.text, draft.attachments)) {
      memory.set(sessionId, draft);
      if (get(key, local !== null) === raw) remove(key, local !== null);
      if (local === null) bases.set(sessionId, null);
    }
    return remember(sessionId, draft);
  } catch {
    return null;
  }
}

function cancel(sessionId: string): void {
  clearTimeout(timers.get(sessionId));
  timers.delete(sessionId);
}

/** Explicit session deletion, unlike clearing the input, removes all copies. */
export function clearDraft(sessionId: string): void {
  cancel(sessionId);
  memory.delete(sessionId);
  bases.delete(sessionId);
  remove(PREFIX + sessionId, true);
  remove(PREFIX + sessionId);
}

function flushPending(): void {
  for (const id of timers.keys()) flushDraft(id);
}

function onVisibilityChange(): void {
  if (document.visibilityState === "hidden") flushPending();
}

export function writeDraft(sessionId: string, draft: Draft): void {
  const initial = restored.get(draft.attachments);
  if (initial?.sessionId === sessionId && initial.text === draft.text) return;
  restored.delete(draft.attachments);
  const key = PREFIX + sessionId;
  if (!bases.has(sessionId)) bases.set(sessionId, revision(get(key)));
  cancel(sessionId);
  memory.set(sessionId, draft);
  if ((!draft.text.trim() && !draft.attachments.length) || isPrivateDraft(draft.text, draft.attachments)) {
    // Clearing and redaction must not wait for the debounce.
    flushDraft(sessionId);
    return;
  }
  // addEventListener deduplicates identical handlers. Register lazily for SSR.
  if (typeof window !== "undefined") window.addEventListener?.("pagehide", flushPending);
  if (typeof document !== "undefined")
    document.addEventListener("visibilitychange", onVisibilityChange);
  timers.set(sessionId, setTimeout(() => flushDraft(sessionId), DEBOUNCE_MS));
}

/** Recheck storage at commit time, even if the storage event is still queued. */
export function flushDraft(sessionId: string): void {
  cancel(sessionId);
  const draft = memory.get(sessionId);
  if (!draft) return;
  const key = PREFIX + sessionId;
  const empty = !draft.text.trim() && !draft.attachments.length;
  if (empty || isPrivateDraft(draft.text, draft.attachments)) {
    const shared = bases.get(sessionId) === revision(get(key));
    remove(key, true);
    if (shared) remove(key);
    if (empty) memory.delete(sessionId);
    bases.set(sessionId, shared ? null : PRIVATE);
    return;
  }

  const id = clientId();
  const raw = JSON.stringify({
    revision: id,
    text: draft.text,
    attachments: draft.attachments,
  });
  // Serialize first: don't leave the expensive part between check and commit.
  const shared = bases.get(sessionId) === revision(get(key));
  if (shared && put(key, raw, false)) {
    bases.set(sessionId, id);
    remove(key, true);
    memory.delete(sessionId);
    return;
  }
  // A stale editor must not overwrite or clear another tab's newer draft.
  // On quota failure retain the complete draft, never a partial attachment list.
  if (shared && bases.get(sessionId) === revision(get(key))) remove(key);
  bases.set(sessionId, PRIVATE);
  if (put(key, raw, true)) memory.delete(sessionId);
  else remove(key, true);
}
