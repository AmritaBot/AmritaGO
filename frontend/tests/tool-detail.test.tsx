import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AuditPanel } from "../src/components/chat/audit-panel";
import {
  buildTrace,
  groupSteps,
  splitProcess,
  splitRuns,
  Trace,
} from "../src/components/chat/trace";
import { createToolFeed, ToolDetail } from "../src/components/chat/tool-detail";
import type { ChatMessage } from "../src/hooks/use-chat-socket";

function event(id: string, name: string, extra = {}) {
  return {
    kind: "event" as const,
    content: "",
    metadata: {
      type: "function_call",
      function_name: name,
      tool_id: id,
      ...extra,
    },
  };
}

test("tool grouping preserves chronology and unique call positions across narration and parallel finishes", () => {
  const items = buildTrace(
    [
      event("a", "file_read"),
      event("b", "file_read"),
      event("b", "file_read", { is_done: true }),
      event("a", "file_read", { is_done: true }),
      event("c", "file_search"),
      { kind: "text", text: "再确认一次" },
      event("d", "file_search"),
      event("e", "unix_run"),
      event("f", "pwsh_run"),
      { kind: "text", text: "回答" },
    ],
    false,
  );
  const { process, answer } = splitProcess(items, false);
  expect(answer).toBe("回答");
  const groups = groupSteps(splitRuns(process));
  expect(
    groups.map((group) =>
      group.kind === "text" ? group.text : group.items.map((i) => i.key),
    ),
  ).toEqual([["a", "b"], ["c"], "再确认一次", ["d"], ["e", "f"]]);
});

test("failed and running groups expand, successful groups collapse; duplicate finish preserves error", () => {
  const trace = [
    event("a", "file_read", { outcome: "failed", is_done: true }),
    event("a", "file_read", { is_done: true }),
    event("b", "unix_run", { is_done: true }),
    event("c", "file_search"),
  ];
  const message = { trace, events: [] } as unknown as ChatMessage;
  const html = renderToStaticMarkup(<Trace message={message} streaming />);
  expect(html).toContain("失败");
  expect(html).toContain("运行中");
  expect(html.match(/aria-expanded="true"/g)).toHaveLength(2);
  expect(html.match(/aria-expanded="false"/g)).toHaveLength(1);
});

test("details stay live, show measured time, mask secrets and withdraw cancellation after completion", () => {
  const feed = createToolFeed();
  const args = JSON.stringify({ key: "sk-abcdef0123456789" });
  const start = event("a", "file_read", { arguments: args });
  const finish = event("a", "file_read", {
    is_done: true,
    result: "<pwd>password</pwd>",
    duration_ms: 485,
  });
  const running = buildTrace([start], true)[0];
  const completed = buildTrace([start, finish], false)[0];
  if (running.kind !== "tool" || completed.kind !== "tool")
    throw new Error("expected a tool");
  const render = () => renderToStaticMarkup(<ToolDetail id="a" feed={feed} />);
  feed.update(new Map([["a", { call: running.call, cancel: () => {} }]]));
  expect(render()).toContain("取消调用");
  feed.update(new Map([["a", { call: completed.call }]]));
  const html = render();
  expect(html).toContain("485 ms");
  expect(html).not.toContain("取消调用");
  expect(html).not.toContain("password");
  expect(html).not.toContain("sk-abcdef0123456789");
  expect(completed.call.input).toBe(args);
});

test("approvals focus one command at a time and do not steal the keyboard", () => {
  const requests = ["one", "two"].map((request_id) => ({
    request_id,
    command: `echo ${request_id}`,
    title: request_id,
    shell: "bash",
    cwd: "/tmp",
    output: "",
    hint: "",
  }));
  const html = renderToStaticMarkup(
    <AuditPanel requests={requests} onSubmit={() => {}} />,
  );
  expect(html).toContain("等待审批 · one");
  expect(html).toContain("下一项审批");
  expect(html).not.toContain("autofocus");
  expect(html.match(/<div hidden/g)).toHaveLength(1);
});
