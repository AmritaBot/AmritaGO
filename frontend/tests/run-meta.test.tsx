import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { RunMeta } from "../src/components/chat/run-meta";
import {
  ContextDetails,
  TokenDetails,
} from "../src/components/chat/usage-details";
import type { TurnUsage } from "../src/lib/api";

const last: TurnUsage = {
  prompt_tokens: 100,
  completion_tokens: 20,
  total_tokens: 120,
  cache_hit: null,
  cache_creation: null,
  requests: 1,
  cost: 0.5,
  currency: "USD",
  tokens_per_second: 10,
  duration_ms: 2000,
  generation_ms: null,
  started_at: 1,
  finished_at: 3,
  context_tokens: 100,
  max_context: 1000,
  context_percent: 10,
  context_messages: 5,
  rounds: 1,
  steps: 0,
  tool_calls: 0,
  workflow: null,
  agent: null,
  preset: null,
  model: null,
  error: null,
};

function render(busy: boolean, count?: number) {
  return renderToStaticMarkup(
    <RunMeta
      busy={busy}
      last={last}
      contextMessages={7}
      live={{
        prompt_tokens: 200,
        completion_tokens: 30,
        total_tokens: 230,
        requests: 2,
        context_percent: 20,
        context_tokens: 200,
        max_context: 1000,
        context_messages: count,
      }}
    />,
  );
}

test("live usage takes precedence and never borrows last turn's cost or throughput", () => {
  const html = render(true, 22);
  expect(html).toContain("22 条消息");
  expect(html).toContain("230 tok");
  expect(html).not.toContain("USD");
  expect(html).not.toContain("tok/s");
  expect(render(true, 0)).toContain("带 0 条消息");
  expect(render(true)).toContain("带 7 条消息");
});

test("idle usage pairs last turn's bill with the refreshed context count", () => {
  const html = render(false, 22);
  expect(html).toContain("带 7 条消息");
  expect(html).toContain("120 tok");
  expect(html).toContain("0.5000 USD");
  expect(html).toContain("10 tok/s");
});

test("cached input is a subset of the prompt, not added to it twice", () => {
  const usage = { ...last, cache_hit: 50, cache_creation: 10 };
  const html = renderToStaticMarkup(
    <TokenDetails title="本轮" usage={usage} />,
  );
  expect(html).toContain("50%");
  for (const value of [120, 40, 50, 10, 20])
    expect(html).toContain(`${value} tok`);
  expect(
    renderToStaticMarkup(<TokenDetails title="本轮" usage={last} />),
  ).not.toContain("缓存命中");
});

test("context shows estimates only when the server supplies them", () => {
  const usage = {
    ...last,
    context_estimate: { system: 30, tools: 50, messages: 20 },
  };
  const html = renderToStaticMarkup(
    <ContextDetails usage={usage} messages={7} />,
  );
  expect(html).toContain("估算值");
  expect(html).toContain("900 tok");
  expect(html).toContain("7 条");
  expect(html).toContain("工具定义");
  expect(
    renderToStaticMarkup(<ContextDetails usage={last} messages={null} />),
  ).not.toContain("工具定义");
});
