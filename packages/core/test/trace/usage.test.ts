import { expect, it } from "vitest";
import { addAttemptUsage, aggregateUsage, normalizeUsage } from "../../src/trace/usage.js";
it("aggregates distinct attempts without adding cache or reasoning subsets again", () => {
  const result = aggregateUsage([
    {
      id: "a",
      usage: normalizeUsage({
        inputTokens: 100,
        outputTokens: 30,
        cacheReadInputTokens: 40,
        reasoningOutputTokens: 10,
      }),
    },
    {
      id: "a",
      usage: normalizeUsage({
        inputTokens: 100,
        outputTokens: 30,
        cacheReadInputTokens: 40,
        reasoningOutputTokens: 10,
      }),
    },
    { id: "b", usage: normalizeUsage({ outputTokens: 5 }) },
  ]);
  expect(result.metrics.outputTokens).toEqual({
    knownTotal: 35,
    knownAttempts: 2,
    totalAttempts: 2,
    coverage: "complete",
  });
  expect(result.metrics.inputTokens).toEqual({
    knownTotal: 100,
    knownAttempts: 1,
    totalAttempts: 2,
    coverage: "partial",
  });
  expect(result.metrics.totalTokens.knownTotal).toBe(130);
  expect(result.metrics.totalTokens.coverage).toBe("partial");
});
it("adds one attempt like aggregateUsage", () => {
  const known = { id: "known", usage: normalizeUsage({ inputTokens: 3, outputTokens: 2 }) };
  const unknown = { id: "unknown", usage: normalizeUsage({}) };
  const next = { id: "next", usage: normalizeUsage({ inputTokens: 4, reasoningOutputTokens: 1 }) };
  for (const list of [[], [known], [unknown], [known, unknown]])
    for (const added of [next, { ...unknown, id: "other" }])
      expect(addAttemptUsage(aggregateUsage(list), added.usage)).toEqual(
        aggregateUsage([...list, added]),
      );
});
it("replaces cumulative attempt updates and keeps unavailable counts unknown", () => {
  const result = aggregateUsage([
    { id: "a", usage: normalizeUsage({ outputTokens: 2 }) },
    { id: "a", usage: normalizeUsage({ outputTokens: 7 }) },
  ]);
  expect(result.metrics.outputTokens.knownTotal).toBe(7);
  expect(result.metrics.inputTokens.knownTotal).toBeNull();
  expect(result.metrics.inputTokens.coverage).toBe("unavailable");
  expect(aggregateUsage([]).metrics.totalTokens.knownTotal).toBe(0);
  expect(() => normalizeUsage({ inputTokens: -1 })).toThrow();
});

it("normalizes partial adapter usage before aggregation instead of producing NaN", async () => {
  const { MessageCodec, AssistantMessage } = await import("../../src/index.js");
  const { fixture } = await import("../test-fixture.js");
  const partial = { inputTokens: 4, outputTokens: 2 } as never;
  const { agent, controller } = await fixture([
    {
      chunks: [{ type: "usage", usage: partial }],
      response: {
        message: MessageCodec.encode(new AssistantMessage("answer")),
        usage: partial,
      },
    },
  ]);
  try {
    const outcome = await agent.generate("ask");
    expect(outcome.status).toBe("completed");
    expect(outcome.usage.metrics.totalTokens).toMatchObject({ knownTotal: 6, coverage: "complete" });
    expect(outcome.usage.metrics.cacheReadInputTokens).toMatchObject({ knownTotal: null, coverage: "unavailable" });
  } finally {
    await controller.dispose();
  }
});

it("rejects adapter usage with invalid token counts", async () => {
  const { MessageCodec, AssistantMessage } = await import("../../src/index.js");
  const { fixture } = await import("../test-fixture.js");
  const { agent, controller } = await fixture([
    {
      response: {
        message: MessageCodec.encode(new AssistantMessage("answer")),
        usage: { inputTokens: Number.NaN } as never,
      },
    },
  ]);
  try {
    const outcome = await agent.generate("ask");
    expect(outcome.status).toBe("failed");
    expect(outcome.error).toMatchObject({ code: "InvalidUsage" });
  } finally {
    await controller.dispose();
  }
});
