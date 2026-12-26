import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  TerminalOutput,
  TerminalPanel,
} from "../src/components/chat/terminal-panel";
import type { ShellSession } from "../src/lib/api";

const run = {
  command: "echo <pwd>do-not-show</pwd>",
  cwd: "/demo",
  timed_out: false,
  exit_code: 0,
  elapsed_ms: 18,
  at: 1,
  output: "\x1b[32mold line\x1b[0m sk-do-not-show-key-abcdef",
};
const last = { ...run, command: "pwd", output: "/demo", at: 2 };
const session: ShellSession = {
  id: "term",
  session_id: "chat",
  workspace: "/demo",
  name: "build",
  active: true,
  running: false,
  alive: true,
  access_mode: "workspace",
  cwd: "/demo",
  root: "/demo",
  shell: "unix",
  executable: "bash",
  executable_configured: false,
  started_at: 1,
  runs: 2,
  last,
  history: [run, last],
};

test("readonly never offers terminal management controls", () => {
  const html = renderToStaticMarkup(
    <TerminalPanel sessionId="chat" accessMode="readonly" />,
  );
  expect(html).toContain("只读模式");
  expect(html).not.toContain("新建终端");
  expect(html).not.toContain("关闭当前终端");
});

test("terminal displays commands in order, preserves ANSI colors and masks credentials", () => {
  const html = renderToStaticMarkup(<TerminalOutput session={session} />);
  expect(html).toContain("exit 0");
  expect(html).toContain("old line");
  expect(html).toContain("color:");
  expect(html.indexOf("old line")).toBeLessThan(html.indexOf("/demo"));
  expect(html).not.toContain("do-not-show");
});

test("clearing affects only past output, and the running state remains visible", () => {
  const html = renderToStaticMarkup(
    <TerminalOutput session={{ ...session, running: true }} clearedAt={1} />,
  );
  expect(html).not.toContain("old line");
  expect(html).toContain("/demo");
  expect(html).toContain("命令执行中");
  expect(
    renderToStaticMarkup(<TerminalOutput session={session} clearedAt={2} />),
  ).toContain("已清屏");
});
