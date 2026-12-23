import assert from "node:assert/strict";
import test from "node:test";

import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import type { CoreEvent } from "@n8n-werk/protocol";
import { LocalSandbox } from "@n8n-werk/sandbox";
import { type ModelMessage, simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";

import {
  ok,
  toolFromDef,
} from "../../src/control/capabilities/tools/define-tool.ts";
import {
  capToolResultOutputs,
  MAX_SDK_TOOL_RESULT_CHARS,
  MAX_SEND_TOOL_RESULT_CHARS,
  truncateMiddle,
} from "../../src/control/loop/history.ts";
import { repairJsonInput } from "../../src/control/loop/repair-tool-call.ts";
import { Session } from "../../src/control/loop/session.ts";
import { baseModelHarness } from "../../src/intelligence/models/harness/registry.ts";

const USAGE = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

const finishChunk = (unified: "stop" | "tool-calls" = "stop") =>
  ({
    type: "finish",
    usage: USAGE,
    finishReason: { unified, raw: unified },
  }) as const;

const textStream = (text: string) => ({
  stream: simulateReadableStream<LanguageModelV4StreamPart>({
    chunks: [
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: text },
      { type: "text-end", id: "t1" },
      finishChunk("stop"),
    ],
  }),
});

const echoTool = toolFromDef({
  description: "Echo a payload",
  schema: z.object({ content: z.string() }),
  run: async ({ content }) => ok(`len=${content.length}`, "echoed"),
});

function makeSession(
  model: MockLanguageModelV4,
  history?: ModelMessage[],
  onCheckpoint?: (c: { at: number; messages: ModelMessage[] }) => void,
) {
  const events: CoreEvent[] = [];
  const session = new Session({
    model,
    modelHarness: baseModelHarness,
    sandbox: new LocalSandbox({ root: process.cwd(), isolation: "none" }),
    tools: { echo: echoTool },
    policy: "auto",
    history,
    onEvent: (e) => events.push(e),
    onCheckpoint,
  });

  return { session, events };
}

test("tool syntax in text never reaches the user, history or the retry prompt", async () => {
  const prefix = "Here is the comparison:\n\n";
  const model = new MockLanguageModelV4({
    doStream: [
      {
        stream: simulateReadableStream<LanguageModelV4StreamPart>({
          chunks: [
            { type: "tool-input-start", id: "pending", toolName: "echo" },
            { type: "text-start", id: "t" },
            { type: "text-delta", id: "t", delta: prefix + "까ണ്ട to=fun" },
            { type: "text-end", id: "t" },
            { type: "text-start", id: "next" },
            {
              type: "text-delta",
              id: "next",
              delta: "ctions.show_view commentary strayjson {}",
            },
            { type: "text-end", id: "next" },
            finishChunk(),
          ],
        }),
      },
      textStream("Two teams improved."),
    ],
  });

  const { session, events } = makeSession(model);
  const result = await session.run("compare");
  assert.equal(result.status, "completed");
  assert.equal(model.doStreamCalls.length, 2);
  const visible = events
    .flatMap((e) => (e.type === "assistant.delta" ? [e.text] : []))
    .join("");

  assert.equal(visible, prefix + "Two teams improved.");
  assert.equal(result.text, visible);
  const retry = JSON.stringify(model.doStreamCalls[1]?.prompt);
  assert.match(retry, /Here is the comparison/);
  assert.match(retry, /structured tool call/);
  assert.doesNotMatch(
    retry + JSON.stringify(session.history),
    /까ണ്ട|to=functions|strayjson/,
  );

  assert.ok(
    events.some(
      (e) => e.type === "tool.finished" && e.callId === "pending" && !e.ok,
    ),
  );

  // Saved history must merge the visible prefix and retry into one assistant message.
  const assistantMessages = session.history.filter(
    (m) => m.role === "assistant",
  );
  assert.equal(assistantMessages.length, 1);
});

test("repeated leaks with visible prefixes merge into one assistant message with no consecutive assistant turns", async () => {
  const model = new MockLanguageModelV4({
    doStream: [
      textStream("Part 1. \n\nto=functions.echo commentary {}"),
      textStream("Part 2. \n\nto=functions.echo commentary {}"),
      textStream("Part 3."),
    ],
  });

  const { session, events } = makeSession(model);
  const result = await session.run("go");
  assert.equal(result.status, "completed");
  assert.equal(model.doStreamCalls.length, 3);
  const visible = events
    .flatMap((e) => (e.type === "assistant.delta" ? [e.text] : []))
    .join("");

  assert.equal(visible, "Part 1. \n\nPart 2. \n\nPart 3.");
  assert.equal(result.text, visible);

  // Retry 2's prompt must not contain consecutive assistant messages.
  const retry2Prompt = model.doStreamCalls[2]?.prompt ?? [];

  for (let i = 1; i < retry2Prompt.length; i++) {
    assert.notEqual(
      retry2Prompt[i - 1]?.role === "assistant" &&
        retry2Prompt[i]?.role === "assistant",
      true,
      "retry prompt must not have consecutive assistant messages",
    );
  }

  const assistantMessages = session.history.filter(
    (m) => m.role === "assistant",
  );
  assert.equal(assistantMessages.length, 1);
});

test("a mid-stream drop followed by a leaked tool header preserves priorWritten text", async () => {
  const model = new MockLanguageModelV4({
    doStream: [
      {
        stream: simulateReadableStream<LanguageModelV4StreamPart>({
          chunks: [
            { type: "text-start", id: "t1" },
            {
              type: "text-delta",
              id: "t1",
              delta: "Already streamed. \n\n",
            },
            {
              type: "error",
              error: Object.assign(new Error("socket hang up"), {
                code: "ECONNRESET",
              }),
            },
          ],
        }),
      },
      textStream("to=functions.echo commentary {}"),
      textStream("Final conclusion."),
    ],
  });

  const events: CoreEvent[] = [];
  const session = new Session({
    model,
    modelHarness: baseModelHarness,
    sandbox: new LocalSandbox({ root: process.cwd(), isolation: "none" }),
    tools: { echo: echoTool },
    policy: "auto",
    retryBackoffMs: [0, 0],
    onEvent: (e) => events.push(e),
  });

  const result = await session.run("go");
  assert.equal(result.status, "completed");
  const visible = events
    .flatMap((e) => (e.type === "assistant.delta" ? [e.text] : []))
    .join("");

  assert.equal(visible, "Already streamed. \n\nFinal conclusion.");
  assert.equal(result.text, visible);
  assert.doesNotMatch(JSON.stringify(session.history), /to=functions/);
  assert.equal(session.history.filter((m) => m.role === "assistant").length, 1);
});

test("a safety notice survives a retry after the visible prefix", async () => {
  const model = new MockLanguageModelV4({
    doStream: [
      textStream("Safety limit: Part omitted.\n\nto=functions.echo commentary"),
      textStream("Here is the summary."),
    ],
  });

  const { session, events } = makeSession(model);
  const result = await session.run("summarize");
  assert.equal(result.status, "completed");
  assert.ok(
    events.some((e) => e.type === "safety.notice" && e.kind === "held-back"),
  );
});

test("repeated text leaks fail closed instead of executing the payload or retrying forever", async () => {
  const model = new MockLanguageModelV4({
    doStream: async () =>
      textStream(
        'Qqqfunction to=functions.echo:commentary simplejson {"content":"oops"}',
      ),
  });

  const { session, events } = makeSession(model);
  const result = await session.run("go");
  assert.equal(result.status, "failed");
  assert.equal(model.doStreamCalls.length, 3);
  assert.ok(
    !events.some(
      (e) => e.type === "assistant.delta" || e.type === "tool.started",
    ),
  );

  assert.doesNotMatch(JSON.stringify(session.history), /oops|Qqqfunction/);
});

test("a bare leaked header with a normal stop retries, then fails closed", async () => {
  const model = new MockLanguageModelV4({
    doStream: async () =>
      textStream('Here is the view.\n\nto=functions.echo {"content":"oops"}'),
  });

  const { session, events } = makeSession(model);
  const result = await session.run("go");
  assert.equal(result.status, "failed");
  assert.equal(model.doStreamCalls.length, 3);
  assert.match(
    JSON.stringify(model.doStreamCalls[1]?.prompt),
    /structured tool call/,
  );

  assert.ok(!events.some((e) => e.type === "tool.started"));
  const visible = events
    .flatMap((e) => (e.type === "assistant.delta" ? [e.text] : []))
    .join("");

  assert.doesNotMatch(visible, /to=functions|oops/);
  assert.doesNotMatch(JSON.stringify(session.history), /to=functions|oops/);
});

test("a fenced example inside a list item completes without a retry", async () => {
  const text =
    'Steps:\n\n- ```json\n  to=functions.echo {"content":"example"}\n  ```\n- Done.';

  const model = new MockLanguageModelV4({
    doStream: async () => textStream(text),
  });
  const { session, events } = makeSession(model);
  const result = await session.run("go");
  assert.equal(result.status, "completed");
  assert.equal(model.doStreamCalls.length, 1);
  assert.ok(!events.some((e) => e.type === "tool.started"));
  assert.equal(
    events
      .flatMap((e) => (e.type === "assistant.delta" ? [e.text] : []))
      .join(""),
    text,
  );
});

test("checkpoints rebuild the merged assistant message and tool call after a leak retry", async () => {
  let call = 0;

  const model = new MockLanguageModelV4({
    doStream: async () => {
      call++;

      if (call === 1) {
        return textStream(
          'Checking now.\n\nto=functions.echo commentary {"content":"leaked"}',
        );
      }

      if (call === 2) {
        return {
          stream: simulateReadableStream<LanguageModelV4StreamPart>({
            chunks: [
              { type: "tool-input-start", id: "c_retry", toolName: "echo" },
              {
                type: "tool-call",
                toolCallId: "c_retry",
                toolName: "echo",
                input: JSON.stringify({ content: "real" }),
              },
              finishChunk("tool-calls"),
            ],
          }),
        };
      }

      return textStream("Done.");
    },
  });

  const checkpoints: { at: number; messages: ModelMessage[] }[] = [];
  const { session } = makeSession(model, undefined, (c) =>
    checkpoints.push(structuredClone(c)),
  );

  const result = await session.run("check it");

  assert.equal(result.status, "completed");

  const rebuilt: ModelMessage[] = [];

  for (const c of checkpoints) {
    rebuilt.splice(c.at, rebuilt.length, ...c.messages);
  }

  assert.deepEqual(rebuilt, session.history);
  assert.ok(
    rebuilt.some(
      (m) =>
        m.role === "assistant" &&
        Array.isArray(m.content) &&
        m.content.some(
          (p) => p.type === "tool-call" && p.toolCallId === "c_retry",
        ),
    ),
  );
});

test("mid-stream transport retry inside an open code fence preserves fenced examples", async () => {
  let call = 0;

  const model = new MockLanguageModelV4({
    doStream: async () => {
      call++;

      if (call === 1) {
        return {
          stream: simulateReadableStream<LanguageModelV4StreamPart>({
            chunks: [
              { type: "text-start", id: "t1" },
              { type: "text-delta", id: "t1", delta: "Example:\n```text\n" },
              {
                type: "error",
                error: Object.assign(new Error("socket hang up"), {
                  code: "ECONNRESET",
                }),
              },
            ],
          }),
        };
      }

      return textStream(
        'to=functions.echo commentary {"content":"example"}\n```\nDone.',
      );
    },
  });

  const { session } = makeSession(model);
  const result = await session.run("show an example");

  assert.equal(result.status, "completed");
  assert.equal(call, 2);
  assert.equal(
    result.text,
    'Example:\n```text\nto=functions.echo commentary {"content":"example"}\n```\nDone.',
  );
});

test("a tool header split across a provider error retry is still caught by the guard", async () => {
  let call = 0;

  const model = new MockLanguageModelV4({
    doStream: async () => {
      call++;

      if (call === 1) {
        return {
          stream: simulateReadableStream<LanguageModelV4StreamPart>({
            chunks: [
              { type: "text-start", id: "t1" },
              { type: "text-delta", id: "t1", delta: "Qqqfunction " },
              { type: "text-end", id: "t1" },
              {
                type: "finish",
                usage: USAGE,
                finishReason: { unified: "error", raw: "error" },
              },
            ],
          }),
        };
      }

      if (call === 2) {
        return textStream('to=functions.echo commentary {"content":"oops"}');
      }

      return textStream("Recovered cleanly.");
    },
  });

  const { session, events } = makeSession(model);
  const result = await session.run("go");

  assert.equal(result.status, "completed");
  assert.equal(call, 3);
  const streamed = events
    .filter((e) => e.type === "assistant.delta")
    .map((e) => e.text)
    .join("");

  assert.doesNotMatch(streamed, /to=functions\.echo|oops/);
  assert.doesNotMatch(
    JSON.stringify(session.history),
    /to=functions\.echo|oops/,
  );
});

test("truncateMiddle preserves head, omission count, and tail", () => {
  const raw = "HEAD_START_" + "x".repeat(10_000) + "_TAIL_END";
  const cut = truncateMiddle(raw, 4_000);
  assert.ok(cut.length < 4_100);
  assert.ok(cut.startsWith("HEAD_START_"));
  assert.ok(cut.endsWith("_TAIL_END"));
  assert.match(cut, /\[\.\.\. \d+ characters omitted \.\.\.\]/);
});

test("capToolResultOutputs returns same array reference when nothing exceeds maxChars", () => {
  const msgs: ModelMessage[] = [
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "c1",
          toolName: "echo",
          output: { type: "text", value: "short" },
        },
      ],
    },
  ];

  assert.equal(capToolResultOutputs(msgs, 4_000), msgs);
});

test("repairJsonInput skips syntax repair above 512 KB without stalling", () => {
  const hugeMalformed = '{"content":"' + "a".repeat(600_000);
  const start = Date.now();
  assert.equal(repairJsonInput(hugeMalformed), undefined);
  assert.ok(Date.now() - start < 200);
});

test("oversized SDK error-text tool results are truncated in history and tool.finished events", async () => {
  const hugeBrokenJson = '{"content":"' + "a".repeat(40_000);
  let call = 0;

  const model = new MockLanguageModelV4({
    doStream: async () => {
      call++;

      if (call === 1) {
        return {
          stream: simulateReadableStream<LanguageModelV4StreamPart>({
            chunks: [
              { type: "tool-input-start", id: "c_bad", toolName: "echo" },
              {
                type: "tool-call",
                toolCallId: "c_bad",
                toolName: "echo",
                input: hugeBrokenJson,
              },
              finishChunk("tool-calls"),
            ],
          }),
        };
      }

      return textStream("Recovered after invalid tool input.");
    },
  });

  const { session, events } = makeSession(model);
  const result = await session.run("go");

  assert.equal(result.status, "completed");
  assert.equal(result.text, "Recovered after invalid tool input.");

  const finished = events.find(
    (e) => e.type === "tool.finished" && e.callId === "c_bad",
  );

  assert.ok(finished && finished.type === "tool.finished");
  assert.equal(finished.ok, false);
  assert.equal(finished.summary, "Invalid tool call");
  assert.ok(
    (finished.output?.length ?? 0) <= MAX_SDK_TOOL_RESULT_CHARS + 100,
    `expected truncated event output, got ${finished.output?.length}`,
  );

  const toolMsg = session.history.find((m) => m.role === "tool");
  assert.ok(toolMsg && toolMsg.role === "tool");
  const part = toolMsg.content[0];
  assert.ok(part && part.type === "tool-result");
  assert.equal(part.output.type, "error-text");
  assert.ok(part.output.value.length <= MAX_SDK_TOOL_RESULT_CHARS + 100);
  assert.match(part.output.value, /Invalid input for tool echo/);
  assert.match(part.output.value, /characters omitted/);
});

test("runaway whitespace in tool-input-delta aborts early, closes tool.started, and retries cleanly", async () => {
  const prompts: unknown[] = [];
  let call = 0;

  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt);
      call++;

      if (call === 1) {
        const wsChunk = " ".repeat(500);

        return {
          stream: simulateReadableStream<LanguageModelV4StreamPart>({
            chunks: [
              { type: "tool-input-start", id: "c_ws", toolName: "echo" },
              {
                type: "tool-input-delta",
                id: "c_ws",
                delta: '{"content":"start',
              },
              { type: "tool-input-delta", id: "c_ws", delta: wsChunk },
              { type: "tool-input-delta", id: "c_ws", delta: wsChunk },
              { type: "tool-input-delta", id: "c_ws", delta: wsChunk },
              { type: "tool-input-delta", id: "c_ws", delta: wsChunk },
              { type: "tool-input-delta", id: "c_ws", delta: wsChunk },
              finishChunk("tool-calls"),
            ],
          }),
        };
      }

      return textStream("Retried cleanly after whitespace abort.");
    },
  });

  const { session, events } = makeSession(model);
  const result = await session.run("go");

  assert.equal(result.status, "completed");
  assert.equal(result.text, "Retried cleanly after whitespace abort.");
  assert.equal(call, 2);

  const started = events.filter(
    (e) => e.type === "tool.started" && e.callId === "c_ws",
  );

  const finished = events.filter(
    (e) => e.type === "tool.finished" && e.callId === "c_ws",
  );

  assert.equal(started.length, 1);
  assert.equal(finished.length, 1);
  assert.ok(finished[0]?.type === "tool.finished" && !finished[0].ok);

  // Retry prompt should include the malformed-call steering reminder.
  const retryPromptStr = JSON.stringify(prompts[1]);
  assert.match(retryPromptStr, /MALFORMED_FUNCTION_CALL/);

  // History should not contain the aborted tool call.
  const hasAbortedCall = session.history.some(
    (m) =>
      m.role === "assistant" &&
      Array.isArray(m.content) &&
      m.content.some((p) => p.type === "tool-call" && p.toolCallId === "c_ws"),
  );

  assert.equal(hasAbortedCall, false);
});

test("runaway escaped newlines in tool-input-delta after streamed prose preserves prose and closes tool.started", async () => {
  const model = new MockLanguageModelV4({
    doStream: async () => {
      const escapedNewlines = "\\n".repeat(300);

      return {
        stream: simulateReadableStream<LanguageModelV4StreamPart>({
          chunks: [
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "Here is what I found." },
            { type: "text-end", id: "t1" },
            { type: "tool-input-start", id: "c_esc", toolName: "echo" },
            { type: "tool-input-delta", id: "c_esc", delta: '{"content":"' },
            { type: "tool-input-delta", id: "c_esc", delta: escapedNewlines },
            { type: "tool-input-delta", id: "c_esc", delta: escapedNewlines },
            { type: "tool-input-delta", id: "c_esc", delta: escapedNewlines },
            { type: "tool-input-delta", id: "c_esc", delta: escapedNewlines },
            finishChunk("tool-calls"),
          ],
        }),
      };
    },
  });

  const { session, events } = makeSession(model);
  const result = await session.run("go");

  assert.equal(result.status, "completed");
  assert.equal(result.text, "Here is what I found.");
  const finished = events.find(
    (e) => e.type === "tool.finished" && e.callId === "c_esc",
  );

  assert.ok(finished && finished.type === "tool.finished" && !finished.ok);
});

test("normal large tool input (100 KB indented HTML) passes through untouched", async () => {
  const html = Array.from(
    { length: 1_500 },
    (_, i) => `      <div class="row-${i}">Item ${i}</div>`,
  ).join("\n");

  assert.ok(html.length > 60_000);
  const jsonInput = JSON.stringify({ content: html });
  let call = 0;

  const model = new MockLanguageModelV4({
    doStream: async () => {
      call++;

      if (call === 1) {
        const chunks: LanguageModelV4StreamPart[] = [
          { type: "tool-input-start", id: "c_big", toolName: "echo" },
        ];

        for (let i = 0; i < jsonInput.length; i += 4_000) {
          chunks.push({
            type: "tool-input-delta",
            id: "c_big",
            delta: jsonInput.slice(i, i + 4_000),
          });
        }

        chunks.push({
          type: "tool-call",
          toolCallId: "c_big",
          toolName: "echo",
          input: jsonInput,
        });

        chunks.push(finishChunk("tool-calls"));

        return {
          stream: simulateReadableStream<LanguageModelV4StreamPart>({ chunks }),
        };
      }

      return textStream("Done with big payload.");
    },
  });

  const { session, events } = makeSession(model);
  const result = await session.run("write html");

  assert.equal(result.status, "completed");
  assert.equal(result.text, "Done with big payload.");
  const finished = events.find(
    (e) => e.type === "tool.finished" && e.callId === "c_big",
  );

  assert.ok(finished && finished.type === "tool.finished" && finished.ok);
  assert.equal(finished.output, `len=${html.length}`);
});

test("send-time ceiling sanitizes pre-existing >1 MB tool-result in resumed history", async () => {
  const giantSavedError =
    "AI_InvalidToolInputError: " + " ".repeat(1_400_000) + "SyntaxError: EOF";

  const savedHistory: ModelMessage[] = [
    { role: "user", content: "original task" },
    {
      role: "assistant",
      content: [
        { type: "tool-call", toolCallId: "c_old", toolName: "echo", input: {} },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "c_old",
          toolName: "echo",
          output: { type: "error-text", value: giantSavedError },
        },
      ],
    },
  ];

  let sentOutputLen = 0;
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      for (const msg of options.prompt) {
        if (msg.role !== "tool") continue;

        for (const p of msg.content) {
          if (
            p.type === "tool-result" &&
            (p.output.type === "text" || p.output.type === "error-text")
          ) {
            sentOutputLen = p.output.value.length;
          }
        }
      }

      return textStream("Resumed cleanly.");
    },
  });

  const { session } = makeSession(model, savedHistory);
  const result = await session.run("continue");

  assert.equal(result.status, "completed");
  assert.equal(result.text, "Resumed cleanly.");
  assert.ok(
    sentOutputLen > 0 && sentOutputLen <= MAX_SEND_TOOL_RESULT_CHARS + 100,
    `expected sanitized output <= 1M chars, got ${sentOutputLen}`,
  );
});
