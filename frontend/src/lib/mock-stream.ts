/** Browser-only test stream for chat rendering; it uses no provider and is not persisted. */

import type { StreamEvent } from "@/lib/api";

const STORAGE_KEY = "amrita:mock-stream";

/** Exported so the footer badge can tell a fabricated run from a real one. */
export const MOCK_WORKFLOW_TITLE = "前端测试模式";

export function isMockMode(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function setMockMode(value: boolean): void {
  try {
    if (value) window.localStorage.setItem(STORAGE_KEY, "1");
    else window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // A blocked localStorage is not a reason to break the panel.
  }
  window.dispatchEvent(new CustomEvent("amrita:mock-mode", { detail: value }));
}

const REASONING = [
  "先看用户到底要什么：这是前端测试模式，没有真的模型。",
  "所以回复只需要覆盖几种渲染路径，尤其是代码块、表格和容器宽度。",
  "给一个短回答就够了，别把界面撑得太长。",
];

/** Thinking that happens *after* a tool ran, so the timeline is not flat. */
const POST_TOOL_REASONING = [
  "工具回来了：三个文件、没有 TODO，说明结论可以短一点。",
  "那就直接给结论，不用再调工具了。",
];

/** Prefix of a fabricated confirmation, so the answer can be routed locally. */
const MOCK_CONFIRM_PREFIX = "mock-confirm-";

/**
 * Audit demo. The confirmation dialog blocks a real turn server-side, so in
 * mock mode it is driven by a fabricated request and answered in-browser.
 */
export function wantsAuditDemo(prompt: string): boolean {
  return /审批|确认|audit|confirm/i.test(prompt);
}

export function isMockConfirm(requestId: string): boolean {
  return requestId.startsWith(MOCK_CONFIRM_PREFIX);
}

/**
 * Parallel-approval demo: two parked calls, where the dialog used to keep
 * only the last request.
 */
export function wantsParallelAuditDemo(prompt: string): boolean {
  return /并行|parallel|多个审批|同时审批/i.test(prompt);
}

/** Interleaved-narration demo: three tool rounds with a paragraph after each. */
export function wantsInterleavedDemo(prompt: string): boolean {
  return /交错|中间消息|interleave/i.test(prompt);
}

/**
 * Request-failure demo: two scripted retry notices, then a final error, so
 * the folded process block and the failure banner can be checked offline.
 */
export function wantsRetryDemo(prompt: string): boolean {
  return /重试|请求失败|retry|fail/i.test(prompt);
}

/**
 * Empty-answer demo: the model streams thinking and then nothing at all, so
 * the guard's notice and its TryAgain button can be checked offline.
 */
export function wantsEmptyDemo(prompt: string): boolean {
  return /空回答|空响应|没有返回|empty/i.test(prompt);
}

/**
 * Math demo: inline, display, and a matrix, so the KaTeX path and the
 * `$$`-repair during streaming can be checked without a provider.
 */
export function wantsMathDemo(prompt: string): boolean {
  return /公式|数学|math|latex|katex|\$\$/i.test(prompt);
}

/**
 * Masking demo: a `<pwd>` chip plus a credential-shaped string. The reply itself
 * is not masked (only a sent bubble is), so the chip is what this shows; the
 * key is there to be copied into the next prompt.
 */
export function wantsMaskDemo(prompt: string): boolean {
  return /掩码|密码|pwd|secret|换行|breaks/i.test(prompt);
}

/**
 * Half-written-syntax demo: every inline construct is briefly unterminated while
 * it streams, which is what `remend` exists to cover.
 */
export function wantsHalfSyntaxDemo(prompt: string): boolean {
  return /半截|未闭合|remend|incomplete/i.test(prompt);
}

/** Does the prompt ask for the plan-panel demo? */
export function wantsTodoDemo(prompt: string): boolean {
  return /计划|待办|todo|plan/i.test(prompt);
}

const MOCK_TODOS = {
  title: "重构解析器",
  total: 4,
  done: 1,
  items: [
    { id: "1", text: "读一遍现有解析器与测试", done: true },
    { id: "2", text: "拆出 tokenizer，保持现有行为", done: false },
    { id: "3", text: "补齐错误位置的用例", done: false },
    { id: "4", text: "跑一遍全量测试并更新文档", done: false },
  ],
};

/** Prefix of a fabricated budget gate, so the answer can be routed locally. */
const MOCK_LIMIT_PREFIX = "mock-limit-";

/** Does the prompt ask for the "continue iterating?" demo? */
export function wantsLimitDemo(prompt: string): boolean {
  return /预算|继续迭代|budget|continue|iterate/i.test(prompt);
}

/** Does the prompt ask for the context-compaction demo? */
export function wantsCompactDemo(prompt: string): boolean {
  return /压缩|compact|摘要/i.test(prompt);
}

/** Tool-cancel demo: the cancel button only exists while the server holds the call. */
export function wantsToolCancelDemo(prompt: string): boolean {
  return /取消|中止|cancel/i.test(prompt);
}

/** Does the prompt ask for the tool-timeout demo? */
export function wantsToolTimeoutDemo(prompt: string): boolean {
  return /超时|timeout/i.test(prompt);
}

export function isMockLimit(requestId: string): boolean {
  return requestId.startsWith(MOCK_LIMIT_PREFIX);
}

function answerFor(prompt: string): string {
  const text = prompt.toLowerCase();
  if (wantsMathDemo(prompt)) {
    return [
      "## 公式渲染",
      "",
      "行内公式：$E = mc^2$，还有 $\\frac{a}{b}$ 与 $x_i^2$。",
      "",
      "块级公式：",
      "",
      "$$",
      "\\int_0^1 x^2 \\,\\mathrm{d}x = \\frac{1}{3}",
      "$$",
      "",
      "矩阵：",
      "",
      "$$",
      "\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}",
      "\\begin{pmatrix} x \\\\ y \\end{pmatrix}",
      "=",
      "\\begin{pmatrix} ax + by \\\\ cx + dy \\end{pmatrix}",
      "$$",
      "",
      "- 行内 `$...$` 与块级 `$$...$$` 都要走 KaTeX",
      "- 块级公式超宽时应该横向滚动，而不是把气泡撑破",
      "- 流式过程中 `$$` 会短暂不闭合，由 remend 补上，不该闪出源码",
      "",
      "参考 [KaTeX 支持的语法](https://katex.org/docs/supported)。",
    ].join("\n");
  }
  if (wantsMaskDemo(prompt)) {
    return [
      "## 掩码与换行",
      "",
      "芯片：<pwd>hunter2</pwd>",
      "",
      "源码长这样：`<pwd>hunter2</pwd>`，渲染后是可点开的芯片。",
      "",
      "凭据形状的字符串只在**用户气泡**里打码，回复本身不打码：",
      "",
      "- 提问里写一个 `sk-proj-abcdefghijklmnop`，气泡里应该显示成 `sk-proj-••••••••…mnop`",
      "- 提问里按回车换行，气泡里就该换行，而不是被折成空格",
      "",
      "这两条只能靠提问本身验证：回复里的换行是 Markdown 段落，不是用户按下的回车。",
    ].join("\n");
  }
  if (wantsHalfSyntaxDemo(prompt)) {
    return [
      "## 流式半截语法",
      "",
      "这一段在流式过程中会短暂出现未闭合的 **粗体**、[链接](https://example.com/very/long/path)、`行内代码` 和 $x^2$，remend 应该把它们补全成可读的样子，而不是闪出星号和括号。",
      "",
      "| 语法 | 半截时的样子 | 补全后 |",
      "| --- | --- | --- |",
      "| 粗体 | `**粗体` | **粗体** |",
      "| 链接 | `[文字](` | [文字](https://example.com) |",
      "| 公式 | `$$x^2` | $x^2$ |",
      "",
      "盯一眼流式过程比看最终结果更有意义。",
    ].join("\n");
  }
  if (text.includes("html") || text.includes("网页")) {
    return [
      "下面是一段可以预览的 HTML：",
      "",
      "```html",
      "<!doctype html>",
      '<html lang="zh-CN">',
      "  <head>",
      '    <meta charset="utf-8" />',
      "    <title>404 Not Found</title>",
      "    <style>",
      "      body { font-family: system-ui, sans-serif; display: grid; place-items: center; height: 100vh; margin: 0; background: #faf7f2; }",
      "      h1 { font-size: 3rem; margin: 0 0 .5rem; color: #7a4b12; }",
      "      p { color: #6b7280; }",
      "    </style>",
      "  </head>",
      "  <body>",
      "    <div>",
      "      <h1>404 Not Found</h1>",
      "      <p>这个页面不存在。</p>",
      "    </div>",
      "  </body>",
      "</html>",
      "```",
      "",
      "点右上角的「运行」可以在弹窗里看效果。",
    ].join("\n");
  }
  if (text.includes("代码") || text.includes("code") || text.includes("```")) {
    return [
      "## 代码块测试",
      "",
      "下面这段用来确认横向滚动不会把气泡撑破：",
      "",
      "```python",
      "def greet(name: str) -> str:",
      '    """Return a greeting that is long enough to matter."""',
      '    return f"hello, {name}! this line is intentionally long so the block scrolls instead of wrapping"',
      "```",
      "",
      "- 行内 `code` 应该有底色",
      "- 列表缩进应该对齐",
    ].join("\n");
  }
  if (text.includes("表") || text.includes("table")) {
    return [
      "| 能力 | 状态 | 说明 |",
      "| --- | --- | --- |",
      "| 流式 | 是 | 这段文字是被切成小块推过来的 |",
      "| 思考 | 是 | 上面的「思考过程」可展开 |",
      "| 工具事件 | 是 | 下面有一条假的调用记录 |",
      "",
      "> 引用块的左边线应该跟着主题色走。",
    ].join("\n");
  }
  if (
    text.includes("图") ||
    text.includes("mermaid") ||
    text.includes("flow")
  ) {
    return [
      "```mermaid",
      "flowchart LR",
      "  A[发送] --> B{测试模式?}",
      "  B -- 是 --> C[本地伪造流]",
      "  B -- 否 --> D[WebSocket]",
      "```",
      "",
      "渲染失败时应该显示源码而不是白屏。",
    ].join("\n");
  }
  return [
    "**前端测试模式**：这条回复由浏览器生成，没有调用任何模型。",
    "",
    "它覆盖的东西：",
    "",
    "1. 分块到达的增量文本（这里是一段一段拼接的）",
    "2. 可折叠的思考过程",
    "3. 一条工具事件",
    "4. 用量与耗时页脚",
    "",
    "刷新页面就会消失，因为什么都没写进会话文件。",
  ].join("\n");
}

/** Split text into human-sized deltas so streaming looks real. */
function chunk(text: string): string[] {
  const out: string[] = [];
  let index = 0;
  while (index < text.length) {
    const size = 6 + Math.floor(Math.random() * 14);
    out.push(text.slice(index, index + size));
    index += size;
  }
  return out;
}

type Scheduler = (fn: () => void, delay: number) => void;
type Emitter = (event: StreamEvent) => void;

/** One tool call as the server reports it: announced, running, finished, result. */
function toolRoundFactory(schedule: Scheduler, onEvent: Emitter) {
  return (
    id: string,
    name: string,
    args: Record<string, unknown>,
    result: string,
    at: number,
  ) => {
    schedule(
      () =>
        onEvent({
          type: "meta",
          content: `Calling function ${name}\n`,
          metadata: {
            type: "function_call",
            function_name: name,
            is_done: false,
            tool_id: id,
            arguments: JSON.stringify(args),
          },
        }),
      at,
    );
    schedule(
      () =>
        onEvent({
          type: "tool_running",
          tool_id: id,
          tool: name,
          timeout: 600,
          started_at: Date.now() / 1000,
        }),
      at + 40,
    );
    schedule(
      () => onEvent({ type: "tool_finished", tool_id: id, outcome: "done" }),
      at + 160,
    );
    schedule(
      () =>
        onEvent({
          type: "meta",
          content: `Called tool ${name}\n`,
          metadata: {
            type: "function_call",
            function_name: name,
            is_done: true,
            tool_id: id,
            result,
          },
        }),
      at + 160,
    );
  };
}

/** Narration between tool rounds; streamed like real deltas. */
function narrationFactory(schedule: Scheduler, onEvent: Emitter) {
  return (text: string, at: number) => {
    const parts = chunk(text);
    parts.forEach((piece, index) => {
      schedule(() => onEvent({ type: "delta", text: piece }), at + index * 24);
    });
    return at + parts.length * 24 + 120;
  };
}

export interface MockTurnOptions {
  prompt: string;
  sessionId: string;
  onEvent: (event: StreamEvent) => void;
  /** Registers a timer so the caller can cancel the whole turn. */
  schedule: (fn: () => void, delay: number) => void;
}

/** Drive one fake turn through the same event handler a real stream uses. */
export function startMockTurn({
  prompt,
  sessionId,
  onEvent,
  schedule,
}: MockTurnOptions): void {
  onEvent({
    type: "start",
    stream_id: `mock-${Date.now()}`,
    session_id: sessionId,
    agent: "mock",
    workflow: "react",
    workflow_title: MOCK_WORKFLOW_TITLE,
    preset: "mock",
    model: "mock-model",
    tools: 0,
  });

  const reasoning = REASONING;
  reasoning.forEach((line, index) => {
    schedule(
      () => onEvent({ type: "reasoning", text: `${line}\n` }),
      120 * (index + 1),
    );
  });

  if (wantsEmptyDemo(prompt)) {
    // Thinking arrives, the answer never does: the turn ends with no text and
    // no tool call, which is exactly what the guard has to catch.
    const now = Date.now();
    schedule(
      () =>
        onEvent({
          type: "error",
          message: "抱歉，模型没有返回文本。",
          entry_id: `mock-entry-${now}`,
          empty_response: true,
        }),
      900,
    );
    schedule(() => onEvent(mockDone(900, 0)), 980);
    return;
  }

  if (wantsTodoDemo(prompt)) {
    schedule(() => onEvent({ type: "todos", todos: MOCK_TODOS }), 300);
  }

  if (wantsParallelAuditDemo(prompt)) {
    // Stagger parallel confirmations so the list grows visibly.
    const stamp = Date.now();
    const parked = [
      {
        title: "Agent 想执行命令",
        command: "du -sh ~/projects/*",
        cwd: "/home/user",
        output: "",
      },
      {
        title: "Agent 想执行命令",
        command: "rm -rf ~/.cache/build",
        cwd: "/home/user",
        output: "$ du -sh ~/.cache/build\n1.2G\t/home/user/.cache/build\n",
      },
    ];
    parked.forEach((item, index) => {
      schedule(
        () =>
          onEvent({
            type: "confirm",
            request_id: `${MOCK_CONFIRM_PREFIX}${stamp}-${index}`,
            title: item.title,
            command: item.command,
            cwd: item.cwd,
            shell: "unix/bash",
            hint: "两个工具同时在等确认：可以分开批准或拒绝，全部答复后这一轮才继续。",
            output: item.output,
          }),
        420 + index * 260,
      );
    });
    return;
  }

  if (wantsAuditDemo(prompt)) {
    // Stop here and wait: the dialog is the rest of this turn.
    schedule(
      () =>
        onEvent({
          type: "confirm",
          request_id: `${MOCK_CONFIRM_PREFIX}${Date.now()}`,
          title: "Agent 想执行命令",
          command: "rm -rf dist && bun run build",
          cwd: "/workspace/example",
          shell: "unix/bash",
          hint: "可以修改命令后再批准；拒绝时请写清理由，它会作为工具结果返回给模型。",
          output:
            "$ bun run build\n" +
            "\x1b[32m✓\x1b[0m 161 modules transformed.\n" +
            "\x1b[33mwarning:\x1b[0m chunk larger than 500 kB\n" +
            "Build completed in 793ms\n",
        }),
      460,
    );
    return;
  }

  if (wantsRetryDemo(prompt)) {
    // One tool round, two retries, then the turn fails with its progress kept.
    const toolRound = toolRoundFactory(schedule, onEvent);
    const now = Date.now();
    const toolId = `mock-call-${now}`;
    toolRound(
      toolId,
      "read_file",
      { path: "backend/app/runtime/agent_retry.py", limit: 80 },
      "lines 1-80：请求失败后从崩溃的请求重试",
      380,
    );
    let cursor = 760;
    const retry = (attempt: number) => {
      schedule(
        () =>
          onEvent({
            type: "meta",
            content: `模型请求失败（AdapterResponseError: [openai] Error code: 503 - {'error': {'message': 'upstream exploded', 'type': 'server_error'}}），1.0 秒后重试（第 ${attempt} 次）…`,
            metadata: { type: "system", extra_type: "retry", attempt },
          }),
        cursor,
      );
      cursor += 900;
    };
    retry(1);
    retry(2);
    schedule(
      () =>
        onEvent({
          type: "error",
          message:
            "AdapterResponseError: [openai] Error code: 503 - {'error': {'message': 'upstream exploded', 'type': 'server_error'}}\n起因：InternalServerError: Error code: 503\n\n本轮已完成的工具调用已保存，下一轮会在此基础上继续。",
          entry_id: `mock-entry-${now}`,
          progress_saved: true,
        }),
      cursor,
    );
    schedule(() => onEvent(mockDone(cursor, 1)), cursor + 80);
    return;
  }

  if (wantsToolCancelDemo(prompt)) {
    // Keep the mock tool running until its cancellation dialog is answered.
    const toolId = `mock-call-${Date.now()}`;
    schedule(
      () =>
        onEvent({
          type: "meta",
          content: "Calling function unix_run\n",
          metadata: {
            type: "function_call",
            function_name: "unix_run",
            is_done: false,
            tool_id: toolId,
            arguments: JSON.stringify({ command: "journalctl -k -f" }),
          },
        }),
      280,
    );
    schedule(
      () =>
        onEvent({
          type: "tool_running",
          tool_id: toolId,
          tool: "unix_run",
          timeout: 600,
          started_at: Date.now() / 1000,
        }),
      320,
    );
    return;
  }

  if (wantsToolTimeoutDemo(prompt)) {
    const toolId = `mock-call-${Date.now()}`;
    schedule(
      () =>
        onEvent({
          type: "meta",
          content: "Calling function unix_run\n",
          metadata: {
            type: "function_call",
            function_name: "unix_run",
            is_done: false,
            tool_id: toolId,
            arguments: JSON.stringify({ command: "journalctl -k -f" }),
          },
        }),
      280,
    );
    schedule(
      () =>
        onEvent({
          type: "tool_running",
          tool_id: toolId,
          tool: "unix_run",
          timeout: 3,
          started_at: Date.now() / 1000,
        }),
      320,
    );
    schedule(() => {
      onEvent({
        type: "meta",
        content: "已超时：这次工具调用超过 3 秒仍未返回，已被终止。",
        metadata: {
          type: "system",
          extra_type: "tool_timeout",
          tool_id: toolId,
          function_name: "unix_run",
        },
      });
      onEvent({
        type: "meta",
        content: "Called tool unix_run\n",
        metadata: {
          type: "function_call",
          function_name: "unix_run",
          is_done: true,
          tool_id: toolId,
          result: "已超时：超过 3 秒仍未返回，已被终止。",
        },
      });
      onEvent({ type: "tool_finished", tool_id: toolId, outcome: "timeout" });
      onEvent({
        type: "delta",
        text: "这条命令超时了，本轮没有中断；在真实环境里模型会收到超时原因并换个做法。",
      });
      onEvent(mockDone(3200, 1));
    }, 3400);
    return;
  }

  if (wantsCompactDemo(prompt)) {
    // Mirror backend compaction states and end the command turn after folding.
    schedule(
      () =>
        onEvent({
          type: "meta",
          content:
            "正在压缩上下文：把较早的 48 条消息折叠成摘要，保留最近 6 条。",
          metadata: {
            type: "system",
            extra_type: "compaction_started",
            folded: 48,
            kept: 6,
          },
        }),
      260,
    );
    schedule(() => {
      onEvent({
        type: "meta",
        content: "已把较早的 48 条消息折叠为摘要（312 字），保留最近 6 条。",
        metadata: {
          type: "system",
          extra_type: "compaction_finished",
          folded: 48,
          kept: 6,
          summary_chars: 312,
        },
      });
      onEvent(mockDone(780, 0));
    }, 780);
    return;
  }

  if (wantsLimitDemo(prompt)) {
    // Emit transcript content before parking at the mock budget gate.
    schedule(
      () =>
        onEvent({
          type: "meta",
          content: "unix_run 被调用（仅前端）",
          metadata: { type: "function_call", function_name: "unix_run" },
        }),
      240,
    );
    schedule(
      () =>
        onEvent({
          type: "delta",
          text: "已经跑了几次工具调用，正在收集中间结果…\n",
        }),
      300,
    );
    schedule(
      () =>
        onEvent({
          type: "limit",
          request_id: `${MOCK_LIMIT_PREFIX}${Date.now()}`,
          budget: 10,
          extension: 5,
          timeout: 300,
        }),
      420,
    );
    return;
  }

  // One call as the runtime reports it: a start event, then the result.
  const now = Date.now();
  const toolId = `mock-call-${now}`;

  /** One tool round: the call opens, runs, closes with a result. */
  const toolRound = toolRoundFactory(schedule, onEvent);
  const narration = narrationFactory(schedule, onEvent);

  const openAt = 460;
  toolRound(
    toolId,
    "mock_tool",
    { path: "src/amrita_core", pattern: "TODO" },
    "mock_tool 的返回内容（前端伪造）：\n- 读取了 3 个文件\n- 没有发现问题",
    openAt,
  );
  let cursor = openAt + 220;

  if (wantsInterleavedDemo(prompt)) {
    cursor = narration(
      "`mock_tool` 只读 metadata，所以中间说明不会影响工具的返回。接下来再读一次 CLI，确认导出不会把正文重复打印。",
      cursor,
    );
    toolRound(
      `mock-call-${now}-2`,
      "read_file",
      { path: "backend/app/cli.py", limit: 60 },
      "lines 170-215：_render_markdown 逐行导出 trace",
      cursor,
    );
    cursor += 220;
    cursor = narration(
      "CLI 导出会把正文打印一次，所以它需要跳过 trace 里的 `text` 条目。最后改一下 `cli.py` 再收尾。",
      cursor,
    );
    toolRound(
      `mock-call-${now}-3`,
      "file_edit",
      { path: "backend/app/cli.py", append: false },
      "edited cli.py +3 -0",
      cursor,
    );
    cursor += 220;
  }

  // Add post-tool reasoning to demonstrate the shared event timeline.
  POST_TOOL_REASONING.forEach((line, index) => {
    schedule(
      () => onEvent({ type: "reasoning", text: `${line}\n` }),
      cursor + index * 90,
    );
  });

  const answerAt = cursor + POST_TOOL_REASONING.length * 90;
  const pieces = chunk(answerFor(prompt));
  pieces.forEach((piece, index) => {
    schedule(
      () => onEvent({ type: "delta", text: piece }),
      answerAt + index * 24,
    );
  });

  const end = answerAt + pieces.length * 24;
  schedule(
    () =>
      onEvent({
        type: "usage",
        usage: {
          prompt_tokens: 42,
          completion_tokens: 180,
          total_tokens: 222,
          requests: 1,
          // Same shape the backend reads off Core's ledger mid-run.
          cache_hit: 0,
          cache_creation: 0,
          context_tokens: 42,
          max_context: 32000,
          context_percent: 0.13,
          context_messages: 2,
        },
      }),
    end,
  );
  schedule(
    () => onEvent(mockDone(end, wantsInterleavedDemo(prompt) ? 3 : 1)),
    end + 60,
  );
}

/** The turn's closing frame; shared by the chat and audit demos. */
function mockDone(duration: number, toolCalls: number): StreamEvent {
  return {
    type: "done",
    usage: {
      prompt_tokens: 42,
      completion_tokens: 180,
      total_tokens: 222,
      cache_hit: null,
      cache_creation: null,
      requests: 1,
      cost: 0,
      currency: "USD",
      tokens_per_second: 40,
      duration_ms: duration,
      generation_ms: null,
      started_at: Date.now() / 1000,
      finished_at: Date.now() / 1000,
      context_tokens: 42,
      max_context: null,
      context_percent: null,
      rounds: 1,
      steps: 0,
      tool_calls: toolCalls,
      workflow: "react",
      agent: "mock",
      preset: "mock",
      model: "mock-model",
      error: null,
    },
    totals: null,
    title: null,
    message_count: null,
    workflow: "react",
    agent: "mock",
  };
}

/**
 * Finish the budget demo after the user answers.
 *
 * Mirrors the backend: "continue" appends LLM requests to *this* turn, so a line
 * says so and the transcript continues; "graceful" winds down; "abort" cuts the
 * turn off without another model request — only a line saying so.
 */
export function finishMockLimit({
  onEvent,
  action,
  extension = 5,
}: {
  onEvent: (event: StreamEvent) => void;
  action: "continue" | "graceful" | "abort";
  extension?: number;
}): void {
  if (action === "abort") {
    onEvent({
      type: "delta",
      text:
        "已按你的选择中断本轮：工具调用预算用完，模型不再继续调用工具。" +
        "需要接着做时发一条新消息即可。",
    });
    onEvent(mockDone(600, 2));
    return;
  }
  onEvent({
    type: "meta",
    content:
      action === "continue"
        ? `用户选择继续迭代：本轮再追加 ${extension} 次 LLM 请求`
        : "按优雅收尾处理：不再调用工具",
    metadata: {
      type: "system",
      extra_type:
        action === "continue" ? "tool_limit_continue" : "tool_call_limit",
    },
  });
  const text =
    action === "continue"
      ? "好的，预算加上了，接着做。这是一段假的续跑输出，用来确认追加请求数之后本轮还能继续。"
      : "好的，就到这里。下面是用已有信息整理出的结论（测试模式，内容是伪造的）。";
  onEvent({ type: "delta", text });
  onEvent(mockDone(600, 2));
}

/**
 * Finish the tool-cancel demo after the user answers.
 *
 * Mirrors the backend: the reason becomes the tool's result, the call is marked
 * cancelled (not "完成"), and the turn keeps going instead of dying.
 */
export function finishMockToolCancel({
  onEvent,
  toolId,
  tool,
  reason,
}: {
  onEvent: (event: StreamEvent) => void;
  toolId: string;
  tool: string;
  reason: string;
}): void {
  const notice = `已取消：用户手动终止了这次工具调用（原因：${reason}）。`;
  onEvent({
    type: "meta",
    content: notice,
    metadata: {
      type: "system",
      extra_type: "tool_cancelled",
      tool_id: toolId,
      function_name: tool,
    },
  });
  onEvent({
    type: "meta",
    content: `Called tool ${tool}\n`,
    metadata: {
      type: "function_call",
      function_name: tool,
      is_done: true,
      tool_id: toolId,
      result: notice,
    },
  });
  onEvent({ type: "tool_finished", tool_id: toolId, outcome: "cancelled" });
  onEvent({
    type: "delta",
    text: "已经停掉这次调用。在真实环境里，这段原因会作为工具结果交给模型，它会换个做法继续。",
  });
  onEvent(mockDone(600, 1));
}

/**
 * Finish the audit demo after the user answers.
 *
 * Mirrors what the backend does with a real decision: a tool event records the
 * outcome and the answer says what happened, so the accepted/edited/rejected
 * paths all get rendered.
 */
export function finishMockAudit({
  onEvent,
  approved,
  command,
  reason,
  original,
  final = true,
}: {
  onEvent: (event: StreamEvent) => void;
  approved: boolean;
  command: string;
  reason: string;
  original: string;
  /** `false` when other fabricated requests are still parked. */
  final?: boolean;
}): void {
  const edited = approved && command.trim() !== original.trim();
  onEvent({
    type: "meta",
    content: approved
      ? `unix_run ${edited ? "（命令已被修改）" : ""} -> exit 0`
      : "unix_run 被拒绝，未执行",
    metadata: {
      type: "function_call",
      function_name: "unix_run",
      arguments: { command: approved ? command : original },
      // `is_done` is what turns the row from 未返回 into 完成.
      is_done: true,
      result: approved ? "exit 0" : "用户拒绝执行",
    },
  });
  // Resolve parallel requests independently and end the turn after the last answer.
  if (!final) return;
  const body = approved
    ? [
        `已按${edited ? "修改后的" : ""}命令执行：`,
        "",
        "```bash",
        command,
        "```",
        "",
        "因为这是前端测试模式，并没有真的运行任何东西。",
      ].join("\n")
    : [
        "**这条命令没有执行。**",
        "",
        reason ? `你的理由：${reason}` : "（没有填写理由）",
        "",
        "在真实环境里，这段理由会作为工具结果返回给模型，它会据此改方案而不是重试。",
      ].join("\n");
  for (const piece of chunk(body)) onEvent({ type: "delta", text: piece });
  onEvent(mockDone(600, 1));
}
