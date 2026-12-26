/** Mask credential-shaped tokens in displayed text only; stored and sent values remain unchanged. */

import { fromMarkdown } from "mdast-util-from-markdown";

const RULES: string[] = [
  // Match provider prefixes longest-first to avoid shorter-prefix collisions.
  String.raw`sk-ant-[A-Za-z0-9_-]{8,}`,
  String.raw`sk-(?:proj-)?[A-Za-z0-9_-]{8,}`,
  String.raw`github_pat_[A-Za-z0-9_]{20,}`,
  String.raw`gh[pousr]_[A-Za-z0-9]{20,}`,
  String.raw`xox[abprs]-[A-Za-z0-9-]{10,}`,
  String.raw`AKIA[0-9A-Z]{16}`,
  String.raw`AIza[0-9A-Za-z_-]{30,}`,
  String.raw`hf_[A-Za-z0-9]{20,}`,
  String.raw`glpat-[A-Za-z0-9_-]{16,}`,
  // `Authorization: Bearer …` — the scheme stays readable, the token does not.
  String.raw`Bearer\s+[A-Za-z0-9._~+/=-]{16,}`,
  // A JWT is three base64url segments; the shape is distinctive enough.
  String.raw`eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`,
];

const SECRET_RE = new RegExp(`(?:${RULES.join("|")})`, "g");

/** Split text into alternating plain strings and secret values. */
export function splitSecrets(text: string): (string | { secret: string })[] {
  if (!text) return [text];
  const parts: (string | { secret: string })[] = [];
  let last = 0;
  SECRET_RE.lastIndex = 0;
  for (const match of text.matchAll(SECRET_RE)) {
    const start = match.index ?? 0;
    if (start > last) parts.push(text.slice(last, start));
    parts.push({ secret: match[0] });
    last = start + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts.length > 0 ? parts : [text];
}

/**
 * What a secret looks like when hidden: keep the part that says *which* kind of
 * key it is, plus the last few characters so two keys are distinguishable.
 * Nothing else — showing a "prefix" of the secret itself defeats the purpose.
 */
export function maskSecret(value: string): string {
  const scheme = /^(Bearer\s+)/i.exec(value)?.[1] ?? "";
  const rest = value.slice(scheme.length);
  const prefix =
    /^(sk-ant-|sk-proj-|sk-|github_pat_|gh[pousr]_|xox[abprs]-|glpat-|AIza|AKIA|hf_)/.exec(
      rest,
    )?.[1] ?? "";
  const body = rest.slice(prefix.length);
  const tail = body.length >= 12 ? rest.slice(-4) : "";
  return `${scheme}${prefix}${"•".repeat(8)}${tail ? `…${tail}` : ""}`;
}

/** Does this text contain anything that would be masked? */
export function hasSecret(text: string): boolean {
  SECRET_RE.lastIndex = 0;
  return SECRET_RE.test(text);
}

export const PASSWORD_MASK = "••••••••";
const NO_PASSWORDS: ReadonlyMap<string, string> = new Map();

/** Only CommonMark code nodes are literal examples. In particular, escaped
 * backticks do not open a code span. Never treat an arbitrary HTML node as code. */
function codeRanges(source: string) {
  const ranges: { start: number; end: number }[] = [];
  if (!/`|~~~|^(?: {4}|\t)/m.test(source)) return ranges;
  const tree = fromMarkdown(source);
  function visit(node: (typeof tree.children)[number] | typeof tree) {
    if (node.type === "code" || node.type === "inlineCode") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) ranges.push({ start, end });
    } else if ("children" in node) {
      for (const child of node.children) visit(child);
    }
  }
  visit(tree);
  return ranges;
}

/** Strip raw secrets before Streamdown can split blocks, repair syntax or
 * interpret their punctuation. Incomplete spans have no revealable value. */
export function protectPasswords(source: string, id: string) {
  const open = /<pwd\s*>/gi;
  let match = open.exec(source);
  if (!match) return { text: source, values: NO_PASSWORDS };

  const ranges = codeRanges(source);
  let range = 0;
  let prefix = `amrita-pwd:${id}:`;
  while (source.includes(prefix)) prefix += ":";
  const values = new Map<string, string>();
  const close = /<\/pwd\s*>/gi;
  let text = "";
  let start = 0;
  do {
    while (range < ranges.length && ranges[range].end <= match.index) range++;
    close.lastIndex = open.lastIndex;
    const closing = close.exec(source);
    const code = ranges[range];
    // A delimiter inside an earlier password disappears during replacement.
    // Do not let it open a literal code region around a later password. The
    // complete example, including its closing tag, must be inside the node.
    if (
      code && code.start >= start && code.start <= match.index &&
      closing && close.lastIndex <= code.end
    ) continue;
    text += source.slice(start, match.index);
    if (!closing) return { text: text + PASSWORD_MASK, values };
    const key = prefix + values.size;
    values.set(key, source.slice(open.lastIndex, closing.index));
    // Keep adjacent code spans distinct and prevent a trailing backslash
    // from escaping the generated opening delimiter.
    if (text.endsWith("`") || text.endsWith("\\")) text += "\u200b";
    text += `\`${key}\``;
    if (source[close.lastIndex] === "`") text += "\u200b";
    start = open.lastIndex = close.lastIndex;
  } while ((match = open.exec(source)));
  return { text: text + source.slice(start), values };
}
