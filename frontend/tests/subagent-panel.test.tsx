import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  SubagentList,
  SubagentPanel,
} from "../src/components/chat/subagent-panel";

const agent = {
  id: "worker",
  name: "worker <pwd>do-not-show</pwd>",
  task: "Review sk-do-not-show-abcdef",
  parent_session_id: "chat",
  status: "running" as const,
  started_at: 100,
  finished_at: null,
  result: null,
  error: null,
};

const actions = { cancel: async () => {}, retry: () => {}, stale: false };

test("inspector shows only loading status before a new session has loaded", () => {
  const html = renderToStaticMarkup(<SubagentPanel sessionId="chat" />);
  expect(html).toContain("正在获取子代理");
  expect(html).not.toContain("停止子代理");
  expect(renderToStaticMarkup(<SubagentPanel sessionId="" />)).toBe("");
  expect(renderToStaticMarkup(<SubagentList {...actions} agents={[]} />)).toBe(
    "",
  );
});

test("only queued and running tasks can be stopped, and labels hide secrets", () => {
  const html = renderToStaticMarkup(
    <SubagentList
      {...actions}
      agents={[
        agent,
        { ...agent, id: "next", status: "queued", started_at: null },
        { ...agent, id: "past", status: "cancelled" },
      ]}
    />,
  );
  expect(html).toContain("1/3 已结束");
  expect(html).toContain("已取消");
  expect(html).toContain("排队中");
  expect(html).toContain("运行中");
  expect(html.match(/aria-label="停止子代理/g)).toHaveLength(2);
  expect(html).not.toContain("do-not-show");
});

test("stale progress keeps masked results and errors, Unix-second durations and retry", () => {
  const html = renderToStaticMarkup(
    <SubagentList
      {...actions}
      stale
      agents={[
        {
          ...agent,
          status: "completed",
          finished_at: 164,
          result: "done <pwd>do-not-show",
        },
        {
          ...agent,
          id: "broken",
          status: "failed",
          error: "oops <pwd>do-not-show</pwd>",
        },
      ]}
    />,
  );
  expect(html).toContain("2/2 已结束");
  expect(html).toContain("1m 4s");
  expect(html).toContain("结果：done");
  expect(html).toContain("错误：oops");
  expect(html).not.toContain("do-not-show");
  expect(html).not.toContain("停止子代理");
  expect(html).toContain("重新同步");
});
