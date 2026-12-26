import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Composer } from "../src/components/chat/composer";

test("inline edit offers the main composer controls without stop/queue actions", () => {
  const noop = () => {};
  const html = renderToStaticMarkup(
    <Composer
      edit={{ saving: false, cancel: noop }}
      busy={false}
      value="/test"
      onChange={noop}
      workspaces={[{ path: "/tmp", name: "测试目录" }]}
      activeWorkspace="/tmp"
      agents={[{ name: "observer", title: "观察助手", description: "" }]}
      activeAgent="observer"
      models={[]}
      activeModel="provider::demo"
      permission="readonly"
      allowedPermissions={["readonly"]}
      commands={[{ name: "test", title: "插件指令", description: "" }]}
      attachments={[{ id: "1", name: "example.png", size: 32, kind: "image" }]}
      guard={{ blocked: null, needsModel: false }}
      onSend={() => false}
      onStop={noop}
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
    />,
  );
  for (const label of ["测试目录", "观察助手", "仅可查看", "插件指令", "example.png", "取消", "保存并重发"]) {
    expect(html).toContain(label);
  }
  expect(html).not.toContain("停止生成");
  expect(html).not.toContain("立即插入");
});
