import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown } from "../src/components/chat/markdown";
import { flushDraft, readDraft, writeDraft } from "../src/lib/draft-store";

test("a partial password is hidden during streaming and after interruption", () => {
  for (const streaming of [true, false]) {
    for (const suffix of ["", "</pw"]) {
      const html = renderToStaticMarkup(
        <Markdown content={`密码 <pwd>mysecret${suffix}`} streaming={streaming} />,
      );
      expect(html).not.toContain("mysecret");
      expect(html).toContain("••••••••");
    }
  }
});

test("adjacent password chips preserve literal punctuation for hover only", () => {
  const html = renderToStaticMarkup(
    <Markdown content={"<pwd>a*b*c</pwd><pwd>`x`$123$</pwd>"} />,
  );
  expect(html.match(/••••••••/g)).toHaveLength(2);
  expect(html).not.toContain("a*b*c");
  expect(html).not.toContain("`x`$123$");
  expect(html).not.toContain("katex");
});

test("clearing a draft removes the stored copy before a remount", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  const data = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => data.get(key),
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  };
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage } });
  try {
    writeDraft("test", { text: "sent", attachments: [] });
    flushDraft("test");
    expect(data.size).toBe(1);
    writeDraft("test", { text: "", attachments: [] });
    expect(readDraft("test")).toBeNull();
    expect(data.size).toBe(0);
  } finally {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
