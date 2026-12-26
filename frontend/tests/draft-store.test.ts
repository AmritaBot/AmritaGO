import { afterEach, beforeEach, expect, test } from "bun:test";
import { clearDraft, flushDraft, readDraft, writeDraft } from "../src/lib/draft-store";

const key = "amrita:draft:abc";
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");

function makeStore() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    removeItem: (key: string) => data.delete(key),
    setItem: (key: string, value: string) => { data.set(key, value); },
  };
}

let shared: ReturnType<typeof makeStore>;
let tab: ReturnType<typeof makeStore>;
const draft = (text: string) => ({ text, attachments: [] });

beforeEach(() => {
  shared = makeStore();
  tab = makeStore();
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: Object.assign(new EventTarget(), { localStorage: shared, sessionStorage: tab }),
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: Object.assign(new EventTarget(), { visibilityState: "hidden" }),
  });
});

afterEach(() => {
  clearDraft("abc");
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else Reflect.deleteProperty(globalThis, "window");
  if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument);
  else Reflect.deleteProperty(globalThis, "document");
});

test("pagehide and visibilitychange persist the last keystroke before debounce", () => {
  writeDraft("abc", draft("before hide"));
  document.dispatchEvent(new Event("visibilitychange"));
  expect(JSON.parse(shared.getItem(key)!).text).toBe("before hide");
  writeDraft("abc", draft("before reload"));
  window.dispatchEvent(new Event("pagehide"));
  expect(JSON.parse(shared.getItem(key)!).text).toBe("before reload");
});

test("a stale write or clear preserves the other tab, keeping both edits", () => {
  shared.setItem(key, JSON.stringify(draft("original")));
  const initial = readDraft("abc")!;
  writeDraft("abc", initial);
  writeDraft("abc", draft("changed here"));
  shared.setItem(key, JSON.stringify(draft("changed elsewhere")));
  flushDraft("abc");
  expect(JSON.parse(shared.getItem(key)!).text).toBe("changed elsewhere");
  expect(readDraft("abc")?.text).toBe("changed here");
  writeDraft("abc", draft(""));
  expect(tab.getItem(key)).toBeNull();
  expect(readDraft("abc")?.text).toBe("changed elsewhere");
});

test("an old editor cannot resurrect another tab's discarded draft", () => {
  writeDraft("abc", draft("shared"));
  flushDraft("abc");
  shared.removeItem(key);
  writeDraft("abc", draft("old editor"));
  flushDraft("abc");
  expect(shared.getItem(key)).toBeNull();
  expect(readDraft("abc")?.text).toBe("old editor");
});

test("private credentials stay in memory and remove previous mirrors", () => {
  shared.setItem(key, JSON.stringify(draft("<pwd>legacy</pwd>")));
  expect(readDraft("abc")?.text).toBe("<pwd>legacy</pwd>");
  expect(shared.getItem(key)).toBeNull();
  for (const text of ["<pwd>unfinished", "sk-1234567890"]) {
    writeDraft("abc", draft("previous"));
    flushDraft("abc");
    writeDraft("abc", draft(text));
    expect(shared.getItem(key)).toBeNull();
    expect(tab.getItem(key)).toBeNull();
    expect(readDraft("abc")?.text).toBe(text);
  }
});

test("if both stores are full the whole attachment survives a session switch", () => {
  shared.setItem = tab.setItem = () => { throw new Error("quota"); };
  const image = { id: "x", name: "photo", kind: "image" as const, size: 3, url: "data:image/png;base64,AAAA" };
  const value = { text: "check", attachments: [image] };
  writeDraft("abc", value);
  flushDraft("abc");
  expect(readDraft("abc")).toEqual(value);
  clearDraft("abc");
  expect(readDraft("abc")).toBeNull();
});
