import { expect, test } from "bun:test";
import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Composer, enterMode } from "../src/components/chat/composer";
import { stopActions } from "../src/components/chat/turn-controls";
import type { QueuedPromptHandle } from "../src/lib/api";

const noop = () => {};
const queued: QueuedPromptHandle[] = [
  {
    id: "a",
    content: "第一项 <pwd>not-for-preview</pwd>",
    attachments: [],
    created_at: 1,
  },
  {
    id: "b",
    content: "",
    created_at: 2,
    attachments: [
      {
        id: "img",
        kind: "image",
        name: "example.png",
        mime: "image/png",
        size: 32,
        path: null,
      },
    ],
  },
];

function render(overrides: Partial<ComponentProps<typeof Composer>> = {}) {
  return renderToStaticMarkup(
    <Composer
      busy
      value="第三项"
      onChange={noop}
      queued={queued}
      workspaces={[]}
      activeWorkspace={null}
      agents={[]}
      activeAgent="default"
      models={[]}
      activeModel="provider::demo"
      permission="readonly"
      attachments={[]}
      guard={{ blocked: null, needsModel: false }}
      onSend={() => true}
      onStop={noop}
      onPromote={noop}
      onRevoke={noop}
      onAttach={noop}
      onRemoveAttachment={noop}
      onSelectWorkspace={noop}
      onAddWorkspace={noop}
      onSelectAgent={noop}
      onSelectModel={noop}
      onSelectPermission={noop}
      onConfigureModel={noop}
      onCommand={noop}
      {...overrides}
    />,
  );
}

test("queue shows ordered, masked previews including attachments and per-item controls", () => {
  const html = render();
  expect(html).toContain("待发送 · 2 条");
  expect(html).toContain('aria-expanded="true"');
  expect(html).toContain("收起");
  expect(html).toContain("第一项");
  expect(html).not.toContain("not-for-preview");
  expect(html).toContain("1 个附件 · example.png");
  expect(html.indexOf("第一项")).toBeLessThan(html.indexOf("example.png"));
  for (const index of [1, 2]) {
    expect(html).toContain(`立即插话：第 ${index} 条`);
    expect(html).toContain(`撤回第 ${index} 条待发送消息`);
  }
});

test("busy composer keeps queue and interruption separate from stopping", () => {
  const inject = {
    graceful: true,
    immediate: true,
    points: [],
    boundary: "步骤结束",
  };
  for (const props of [
    { inject },
    { inject, stopping: true },
    { inject: null },
  ]) {
    const html = render(props);
    expect(html).toContain('aria-label="加入发送队列"');
    expect(html).toContain('aria-label="立即插话"');
    expect(html).toContain("立即停止");
    expect(html.includes("更多停止选项")).toBe(Boolean(props.inject && !props.stopping));
  }
  expect(render({ value: "" })).not.toContain('aria-label="立即插话"');
  expect(render({ busy: false, queued: [] })).toContain('aria-label="发送"');
});

test("busy Enter queues, explicit interruption is never applied to an idle turn or editor", () => {
  expect(enterMode(true, false, { ctrlKey: false, metaKey: false })).toBeUndefined();
  for (const keys of [{ ctrlKey: true, metaKey: false }, { ctrlKey: false, metaKey: true }]) {
    expect(enterMode(true, false, keys)).toBe("immediate");
    expect(enterMode(false, false, keys)).toBeUndefined();
    expect(enterMode(true, true, keys)).toBeUndefined();
  }
});

test("clear is offered only for queued items with a handler; graceful needs a live boundary", () => {
  const actions = { onStop: noop, count: 2, onStopAndClear: noop };
  expect(stopActions(actions)).toEqual({ clear: true, graceful: false });
  expect(stopActions({ ...actions, count: 0 }).clear).toBeFalse();
  expect(stopActions({ ...actions, onStopAndClear: undefined }).clear).toBeFalse();
  expect(render({ ...actions, runStatus: <span>测试进行中</span> })).toContain("测试进行中");
  expect(render({ ...actions })).toContain("更多停止选项");
  expect(render({ ...actions, queued: [] })).not.toContain("更多停止选项");
});

test("editing never exposes the bottom composer's queue", () => {
  const html = render({ edit: { saving: false, cancel: noop }, busy: false });
  expect(html).toContain("保存并重发");
  expect(html).not.toContain("第一项");
  expect(html).not.toContain("待发送消息");
  expect(html).not.toContain("立即插话");
});
