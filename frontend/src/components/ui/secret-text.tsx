/**
 * Renders a string with credential-looking tokens masked, revealing the
 * original on hover or keyboard focus.
 *
 * Only mount the plaintext during an explicit reveal. This is display privacy,
 * not encryption: the original message and sent payload are unchanged.
 */

import { useId, useMemo, useState } from "react";

import { maskSecret, splitSecrets } from "@/lib/secrets";
import { cn } from "@/lib/utils";

/**
 * One masked value: a truncated chip that reveals the original on hover or
 * keyboard focus.
 *
 * `masked` is passed in when the caller knows what the hidden form should look
 * like — a `<pwd>` span has no prefix to keep, so it is not the same shape as a
 * provider key.
 */
export function MaskedToken({
  value,
  masked,
}: {
  value: string;
  masked?: string;
}) {
  const shown = masked ?? maskSecret(value);
  const tooltipId = useId();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const revealed = hovered || focused;
  return (
    // Use tabIndex so the inline control remains valid inside links.
    <span className="relative inline">
      <span
        tabIndex={0}
        aria-describedby={revealed ? tooltipId : undefined}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            setFocused(false);
            setHovered(false);
          }
        }}
        className={cn(
          "cursor-help rounded-[3px] bg-current/15 px-1 font-mono text-[0.9em] underline decoration-dotted underline-offset-2",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-current/40",
        )}
      >
        {shown}
      </span>
      {revealed && (
        <span
          id={tooltipId}
          role="tooltip"
          className={cn(
            "pointer-events-none absolute top-full left-0 z-30 mt-1 w-max max-w-[min(80vw,32rem)]",
            "rounded-md border border-border bg-popover px-2 py-1 font-mono text-[11px] leading-relaxed break-all whitespace-pre-wrap",
            "text-popover-foreground shadow-md",
          )}
        >
          {value}
        </span>
      )}
    </span>
  );
}

export function SecretText({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  const parts = useMemo(() => splitSecrets(text), [text]);
  if (parts.length === 1 && typeof parts[0] === "string") {
    return <>{text}</>;
  }
  return (
    <span className={className}>
      {parts.map((part, index) =>
        typeof part === "string" ? (
          part
        ) : (
          <MaskedToken
            key={`${index}-${part.secret.slice(-4)}`}
            value={part.secret}
          />
        ),
      )}
    </span>
  );
}
