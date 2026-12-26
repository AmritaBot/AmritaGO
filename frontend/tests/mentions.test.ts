import { expect, test } from "bun:test";
import { attachmentLabel, mentionAt, referenceFor, referenceKey, wireAttachment } from "../src/lib/mentions";
import { isPrivateDraft } from "../src/lib/draft-store";

test("mentions parse at the cursor without treating email, credentials or previous lines as references", () => {
  const text = "参考@file:src/a b.ts:12-20 和其他内容";
  const end = text.indexOf(" 和");
  const query = mentionAt(text, end)!;
  expect(query).toMatchObject({ kind: "file", startLine: 12, endLine: 20, q: "src/a b.ts" });
  expect(text.slice(0, query.start) + text.slice(query.end)).toBe("参考 和其他内容");
  for (const input of ["x@host.cn", "@abc\ndef", "<pwd>@secret", "@@"]) {
    expect(mentionAt(input, input.length)).toBeNull();
  }
  expect(mentionAt("@a:2-1", 6)?.invalidRange).toBe(true);
  expect(mentionAt("@", 1)?.kind).toBe("all");
  expect(mentionAt("@session:测试:4", 13)).toMatchObject({ kind: "session", q: "测试:4" });
});

test("file ranges and session ids survive queue, edit and retry without leaking extra metadata", () => {
  const query = mentionAt("@a:1-3", 6)!;
  const file = referenceFor({ kind: "file", name: "a", path: "src/a", size: 450 }, query);
  const session = referenceFor({ kind: "session", name: "讨论", sessionId: "example" }, mentionAt("@", 1)!);
  expect(attachmentLabel(file, true)).toBe("@src/a:1-3");
  expect(attachmentLabel(session)).toBe("@讨论");
  for (const item of [file, session]) {
    const restored = JSON.parse(JSON.stringify({ ...item, size: 100, private: "no", url: "discard" }));
    expect(wireAttachment(restored)).toEqual(item);
    expect(referenceKey(item)).toEqual(referenceKey({ ...item, id: "new" }));
  }
  const sensitive = { ...session, name: "<pwd>private</pwd>" };
  expect(attachmentLabel(sensitive)).not.toContain("private");
  expect(isPrivateDraft("", [sensitive])).toBe(true);
});
