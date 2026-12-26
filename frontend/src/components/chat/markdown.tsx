/**
 * Streaming-safe Markdown renderer, built on Streamdown.
 *
 * Streamdown is the parser and the streaming engine: it splits the text into
 * blocks, repairs half-written syntax with `remend` (an unterminated `**`,
 * `$$`, or link), and re-renders only the block that changed. What it does not
 * decide is how anything looks — every tag is rendered as itself here and the
 * `.md` rules in `styles.css` do the presentation, so the bubble keeps the
 * typography it had before.
 *
 * Two things stay ours:
 *
 * 1. **Code.** Fenced blocks go to `CodeBlock` (copy, download, HTML preview)
 *    and `mermaid` fences to `MermaidBlock`. Streamdown marks a fenced block by
 *    cloning the `code` element with `data-block`, which is how the two
 *    renderers tell a fence from inline code.
 * 2. **Secrets.** Passwords are isolated before parsing and rendered as chips.
 */

import {
  Children,
  cloneElement,
  createContext,
  createElement,
  isValidElement,
  lazy,
  memo,
  Suspense,
  useContext,
  useId,
  useMemo,
  type ReactElement,
  type ReactNode,
} from "react";
import { createMathPlugin } from "@streamdown/math";
import {
  Streamdown,
  defaultRemarkPlugins,
  type Components,
} from "streamdown";

import { MaskedToken, SecretText } from "@/components/ui/secret-text";
import { CodeBlock } from "@/components/chat/code-block";
import { PASSWORD_MASK, protectPasswords } from "@/lib/secrets";
import { cn } from "@/lib/utils";

// Mermaid is ~1 MB; only pay for it when a diagram actually shows up.
const MermaidBlock = lazy(() =>
  import("./mermaid-block").then((mod) => ({ default: mod.MermaidBlock })),
);

/** Lets the fenced-code renderer know the message is still growing. */
const StreamingContext = createContext(false);

/**
 * Math, as a Streamdown plugin.
 *
 * Single-dollar inline math is on because `remark-math` had it on: turning it
 * off would silently stop rendering `$x^2$` in messages that already use it.
 */
const math = createMathPlugin({ singleDollarTextMath: true });

/** Hoisted so Streamdown's memo comparison sees the same object every render. */
const PLUGINS = { math };
const REMEND = { linkMode: "text-only", inlineKatex: true } as const;
const LINK_SAFETY = { enabled: false };

function MermaidCode({ code }: { code: string }) {
  const streaming = useContext(StreamingContext);
  return (
    <Suspense
      fallback={
        <pre className="mermaid-block font-mono text-xs whitespace-pre-wrap text-muted-foreground">
          {code}
        </pre>
      }
    >
      <MermaidBlock code={code} streaming={streaming} />
    </Suspense>
  );
}

/** A fenced block with its own toolbar; `pre` is skipped (see `code`). */
function FencedCode({
  className,
  children,
}: {
  className?: string;
  children?: ReactNode;
}) {
  const streaming = useContext(StreamingContext);
  const language = /language-([\w+#-]+)/.exec(className ?? "")?.[1] ?? "";
  if (language === "mermaid") return <MermaidCode code={String(children)} />;
  return (
    <CodeBlock
      code={String(children)}
      language={language}
      streaming={streaming}
    />
  );
}

const PasswordContext = createContext<ReadonlyMap<string, string>>(new Map());

/** Ordinary inline code should not subscribe to the changing password map. */
function PasswordCode({ token, fallback }: { token: string; fallback: ReactNode }) {
  const value = useContext(PasswordContext).get(token);
  return value === undefined ? fallback : (
    <MaskedToken value={value} masked={PASSWORD_MASK} />
  );
}

/** Inline code, shared by the plain and the secret-masking component maps. */
function InlineCode({
  className,
  children,
  mask,
  ...props
}: {
  className?: string;
  children?: ReactNode;
  mask: boolean;
  [key: string]: unknown;
}) {
  const code = (
    <code className={className} {...props}>
      {mask ? maskChildren(children) : children}
    </code>
  );
  return typeof children === "string" && children.startsWith("amrita-pwd:") ? (
    <PasswordCode token={children} fallback={code} />
  ) : code;
}

/** Props every element renderer receives from Streamdown. */
type ElementProps = {
  children?: ReactNode;
  node?: unknown;
  [key: string]: unknown;
};

/**
 * Render a tag as itself.
 *
 * Streamdown ships a styled component per tag; the chat already has its own
 * typography, so the element is passed through untouched and `.md` styles it.
 */
function plain(tag: string) {
  return ({ children, node: _node, ...props }: ElementProps) =>
    createElement(tag, props, children);
}

/** Tags whose text is masked when the message may contain credentials. */
const TEXT_TAGS = [
  "p",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "td",
  "th",
  "dt",
  "dd",
  "blockquote",
  "strong",
  "em",
  "del",
] as const;

/** Everything that is rendered as a plain element, masked or not. */
const PLAIN_TAGS = [
  ...TEXT_TAGS,
  "ul",
  "ol",
  "table",
  "thead",
  "tbody",
  "tr",
  "hr",
  "img",
  "sup",
  "sub",
  "section",
] as const;

/** The fenced-code marker Streamdown's `pre` puts on the `code` element. */
const BLOCK_MARKER = "data-block";

function isFenced(className: string | undefined, props: ElementProps): boolean {
  return BLOCK_MARKER in props || /language-/.test(className ?? "");
}

const components: Components = {
  ...(Object.fromEntries(
    PLAIN_TAGS.map((tag) => [tag, plain(tag)]),
  ) as Components),
  /**
   * Keep the fence marker but drop Streamdown's wrapper div: `CodeBlock`
   * already draws its own frame, and the marker is what tells the `code`
   * renderer that this is a fence rather than inline code.
   */
  pre({ children }) {
    if (!isValidElement(children)) return <>{children}</>;
    return (
      <>
        {cloneElement(children as ReactElement<Record<string, unknown>>, {
          [BLOCK_MARKER]: "true",
        })}
      </>
    );
  },
  code({ node: _node, className, children, ...props }) {
    if (isFenced(className, props)) {
      return <FencedCode className={className}>{children}</FencedCode>;
    }
    return (
      <InlineCode className={className} mask={false} {...props}>
        {children}
      </InlineCode>
    );
  },
  a({ node: _node, href, children, ...props }) {
    return (
      <a href={href} target="_blank" rel="noreferrer noopener" {...props}>
        {children}
      </a>
    );
  },
};

/**
 * Replace strings inside a rendered element with a masked version.
 *
 * Elements are left alone: each one that can hold text has its own entry in
 * `maskedComponents`, so the recursion happens through the component map
 * rather than by cloning nodes here.
 */
function maskChildren(children: ReactNode): ReactNode {
  if (typeof children === "string") return <SecretText text={children} />;
  if (Array.isArray(children)) {
    return Children.map(children, (child) =>
      typeof child === "string" ? <SecretText text={child} /> : child,
    );
  }
  return children;
}

const maskedComponents: Components = {
  ...components,
  ...(Object.fromEntries(
    TEXT_TAGS.map((tag) => [
      tag,
      ({ children, node: _node, ...props }: ElementProps) =>
        createElement(tag, props, maskChildren(children)),
    ]),
  ) as Components),
  pre({ children }) {
    if (!isValidElement(children)) return <>{children}</>;
    return (
      <>
        {cloneElement(children as ReactElement<Record<string, unknown>>, {
          [BLOCK_MARKER]: "true",
        })}
      </>
    );
  },
  code({ node: _node, className, children, ...props }) {
    if (isFenced(className, props)) {
      return <FencedCode className={className}>{children}</FencedCode>;
    }
    return (
      <InlineCode className={className} mask {...props}>
        {children}
      </InlineCode>
    );
  },
  a({ node: _node, href, children, ...props }) {
    return (
      <a href={href} target="_blank" rel="noreferrer noopener" {...props}>
        {maskChildren(children)}
      </a>
    );
  },
};

/** The parts of an mdast node this file needs. */
interface MdastNode {
  type?: string;
  value?: string;
  children?: MdastNode[];
}

/** Replace newlines in text nodes with real line breaks, in place. */
function splitSoftBreaks(node: MdastNode): void {
  if (!node.children) return;
  const next: MdastNode[] = [];
  for (const child of node.children) {
    const value = child.type === "text" ? child.value : undefined;
    if (typeof value === "string" && value.includes("\n")) {
      value.split("\n").forEach((part, index) => {
        if (index > 0) next.push({ type: "break" });
        if (part) next.push({ type: "text", value: part });
      });
      continue;
    }
    splitSoftBreaks(child);
    next.push(child);
  }
  node.children = next;
}

/**
 * Keep the line breaks the author typed.
 *
 * Markdown folds a single newline into a space, which is right for prose and
 * wrong for a chat message: what the user pressed Enter for has to survive.
 */
function remarkHardBreaks() {
  return (tree: unknown) => {
    splitSoftBreaks(tree as MdastNode);
  };
}

const REMARK_PLUGINS = Object.values(defaultRemarkPlugins);
const REMARK_PLUGINS_BREAKS = [...REMARK_PLUGINS, remarkHardBreaks];

export const Markdown = memo(function Markdown({
  content,
  streaming,
  className,
  maskSecrets = false,
  breaks = false,
}: {
  content: string;
  streaming?: boolean;
  className?: string;
  /** Mask credential-shaped tokens and reveal them on hover. */
  maskSecrets?: boolean;
  /** Treat a single newline as a line break instead of a space. */
  breaks?: boolean;
}) {
  const id = useId();
  const { text, values } = useMemo(() => protectPasswords(content, id), [content, id]);
  return (
    <StreamingContext.Provider value={Boolean(streaming)}>
      <PasswordContext.Provider value={values}>
        <Streamdown
          // `md` sits on Streamdown's own wrapper so the block spacing and the
          // streaming caret keep applying to the blocks it renders.
          className={cn(
            "md space-y-[0.75em]",
            streaming && "md-streaming",
            className,
          )}
          // Static mode skips the repair pass and the animation bookkeeping; a
          // finished message has nothing left to repair.
          mode={streaming ? "streaming" : "static"}
          isAnimating={Boolean(streaming)}
          plugins={PLUGINS}
          remend={REMEND}
          linkSafety={LINK_SAFETY}
          components={maskSecrets ? maskedComponents : components}
          remarkPlugins={breaks ? REMARK_PLUGINS_BREAKS : REMARK_PLUGINS}
        >
          {text}
        </Streamdown>
      </PasswordContext.Provider>
    </StreamingContext.Provider>
  );
});
