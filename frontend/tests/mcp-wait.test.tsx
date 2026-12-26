import { expect, spyOn, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { McpWait } from "../src/components/chat/mcp-wait";
import type { McpWaitState } from "../src/hooks/use-chat-socket";
import { api, type MCPServerInput } from "../src/lib/api";

const wait: McpWaitState = {
  type: "mcp_wait", stream_id: "turn", session_id: "chat",
  servers: ["project", "docs"], skipping: false,
};

test("MCP waiting shows outstanding names only, hides on clear, locks pending skip", () => {
  const render = (state: McpWaitState | null) => renderToStaticMarkup(
    <McpWait wait={state} onSkip={() => {}} />,
  );
  expect(render(null)).toBe("");
  expect(render({ ...wait, servers: [] })).toBe("");
  expect(render(wait)).toContain("project、docs");
  expect(render(wait)).toContain("本轮跳过等待");
  const skipping = render({ ...wait, servers: ["docs"], skipping: true });
  expect(skipping).not.toContain("project");
  expect(skipping).toContain("disabled");
  expect(skipping).toContain("正在跳过");
});

test("MCP routes scope lists by workspace and mutations by id rather than name", async () => {
  const server: MCPServerInput = {
    name: "docs", enabled: true, transport: "http://localhost/mcp",
    scope: "workspace", workspace: "/work/a b&c",
  };
  const mock = spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({}));
  try {
    await api.listMcp();
    await api.listMcp(server.workspace);
    await api.saveMcp(server);
    await api.updateMcp("w:1", server);
    await api.toggleMcp("w:1", false);
    await api.reconnectMcp("w:1");
    await api.deleteMcp("w:1");
    expect(mock.mock.calls.map(([url, init]) => [url, init?.method ?? "GET"])).toEqual([
      ["/api/mcp", "GET"], ["/api/mcp?workspace=%2Fwork%2Fa%20b%26c", "GET"],
      ["/api/mcp", "POST"], ["/api/mcp/w%3A1", "PUT"],
      ["/api/mcp/w%3A1/toggle?enabled=false", "POST"],
      ["/api/mcp/w%3A1/reconnect", "POST"], ["/api/mcp/w%3A1", "DELETE"],
    ]);
    for (const i of [2, 3]) expect(mock.mock.calls[i][1]?.body).toBe(JSON.stringify(server));
  } finally {
    mock.mockRestore();
  }
});
