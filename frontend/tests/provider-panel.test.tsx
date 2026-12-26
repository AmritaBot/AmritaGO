import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ProviderPanel } from "../src/components/chat/provider-panel";
import type { Provider } from "../src/lib/api";

function panel(providers: Provider[]) {
  return renderToStaticMarkup(
    <ProviderPanel
      providers={providers}
      models={[]}
      protocols={["openai", "anthropic"]}
      active={null}
      onReload={async () => {}}
    />,
  );
}

test("new provider form has no actions for a saved endpoint", () => {
  const html = panel([]);
  expect(html).toContain("创建 Provider");
  expect(html).not.toContain("编辑 Provider");
  expect(html).not.toContain('id="m-id"');
  expect(html).not.toContain("保存更改");
});

test("first provider is loaded for editing without an extra click", () => {
  const html = panel([{
    id: "saved", name: "Gateway A", base_url: "https://gateway.test/v1",
    protocol: "anthropic", max_context: null, max_output: 8192,
    enabled: true, has_api_key: true, created_at: 0, updated_at: 0, models: [],
  }]);
  expect(html).toContain("编辑 Provider");
  expect(html).toContain('value="Gateway A"');
  expect(html).toContain('value="https://gateway.test/v1"');
  expect(html).toContain("已保存，留空则不修改");
  expect(html).toContain('id="m-id"');
  expect(html).toContain("保存更改");
  expect(html).not.toContain("创建 Provider");
});
