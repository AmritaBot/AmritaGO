import type { MentionCandidate, PromptAttachment, Reference } from "./api";
import { clientId } from "./client-id";
import { hasSecret, maskSecret, PASSWORD_MASK, splitSecrets } from "./secrets";

export type MentionKind = MentionCandidate["kind"] | "all";
export type MentionQuery = {
  start: number;
  end: number;
  kind: MentionKind;
  q: string;
  startLine?: number;
  endLine?: number;
  invalidRange?: boolean;
};

/** Only a query at the caret is active; never send the entire draft to search. */
export function mentionAt(text: string, end: number): MentionQuery | null {
  const prefix = text.slice(0, end);
  const start = prefix.lastIndexOf("@");
  if (start < 0 || /[\w.+%@/-]/.test(prefix.charAt(start - 1))) return null;
  const raw = prefix.slice(start + 1);
  if (/[\r\n<>]/.test(raw) || /^\s/.test(raw) || raw.length > 530) return null;
  if (hasSecret(raw)) return null;
  const lower = prefix.toLowerCase();
  if (lower.lastIndexOf("<pwd") > lower.lastIndexOf("</pwd")) return null;
  const filter = /^(file|session):/i.exec(raw);
  const kind = (filter?.[1].toLowerCase() ?? "all") as MentionKind;
  const query = raw.slice(filter?.[0].length ?? 0);
  const lines = kind !== "session" && /:(\d+)(?:-(\d*))?$/.exec(query);
  const q = lines ? query.slice(0, lines.index) : query;
  if (q.length > 512) return null;
  if (!lines) return { start, end, q, kind };
  const startLine = Number(lines[1]);
  const endLine = lines[2] == null ? undefined : Number(lines[2]);
  const invalidRange = !Number.isSafeInteger(startLine) || startLine < 1 ||
    (endLine != null && (!Number.isSafeInteger(endLine) || endLine < startLine));
  return { start, end, kind: "file", q, startLine, endLine, invalidRange };
}

export function referenceFor(item: MentionCandidate, query: MentionQuery): Reference {
  const id = clientId();
  const name = item.name;
  if (item.kind === "session") return { kind: "session", id, name, sessionId: item.sessionId };
  return { kind: "file", id, name, path: item.path, startLine: query.startLine, endLine: query.endLine };
}

/** History and localStorage may include server-only keys. Whitelist wire fields on every send. */
export function wireAttachment(item: PromptAttachment): PromptAttachment {
  const { kind, id, name } = item;
  if (kind === "session") return { kind, id, name, sessionId: item.sessionId };
  if (kind === "file") return { kind, id, name, path: item.path, startLine: item.startLine, endLine: item.endLine };
  return { kind, id, name, path: item.path ?? null, url: item.url ?? null };
}

export function referenceKey(item: PromptAttachment) {
  if (item.kind === "session") return `session:${item.sessionId}`;
  if (item.kind === "file") return `file:${item.path}:${item.startLine ?? ""}:${item.endLine ?? ""}`;
  return item.id;
}

export function safeLabel(text: string) {
  const safe = text.replace(/<pwd\s*>[\s\S]*?(?:<\/pwd\s*>|$)/gi, PASSWORD_MASK);
  return splitSecrets(safe).map((part) => typeof part === "string" ? part : maskSecret(part.secret)).join("");
}

export function attachmentLabel(item: PromptAttachment, full = false) {
  const name = safeLabel(item.name);
  if (item.kind === "session") return `@${name}`;
  if (item.kind !== "file") return name;
  const suffix = item.startLine ? `:${item.startLine}${item.endLine ? `-${item.endLine}` : ""}` : "";
  return `@${full ? safeLabel(item.path) : name}${suffix}`;
}
