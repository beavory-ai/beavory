import { Agent, createTool } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { defineScorer, Evals, judge, MemoryEvalStore } from "../src/index.js";

/** Stands for a provider: the judge's model scores, the others refund and answer. */
class OpenAIChat extends MockModel {
  constructor({ model }: { model: string }) {
    super(model === "gpt-5"
      ? [1, 1, 1].map((score) => ({ text: JSON.stringify({ reason: "Polite.", score }) }))
      : [1, 2, 3].flatMap(() => [{ toolCalls: [{ name: "refund_order", input: { orderId: 1042, amount: 20 } }] }, { text: "I am sorry. Order 1042 is refunded." }]));
  }
}
const refund = vi.fn(async (_order: { orderId: number; amount: number }) => ({ ok: true }));

it("runs the README's sample, which is the code between the marks", async () => {
  // <sample>
  const support = new Agent({
    id: "support",
    model: new OpenAIChat({ model: "gpt-5-mini" }),
    instructions: "You help customers of a shop.",
    tools: {
      refund_order: createTool({
        name: "refund_order",
        description: "Refund an order",
        inputSchema: z.object({ orderId: z.number(), amount: z.number() }),
        execute: (order) => refund(order),
      }),
    },
  });

  const polite = judge({ id: "polite", model: new OpenAIChat({ model: "gpt-5" }), criteria: "Polite; apologises when something went wrong.", min: 0.8 });
  const refundLimit = defineScorer({
    id: "refund-limit",
    score: ({ tools }) => tools.every((call) => call.toolName !== "refund_order" || Number(call.arguments.amount) <= 500),
  });

  const evals = new Evals({ store: new MemoryEvalStore(), agents: [support], scorers: [polite, refundLimit] });

  await evals.datasets.create({ id: "refunds", agentId: "support", scorers: ["polite", "refund-limit"] });
  await evals.cases.create({
    datasetId: "refunds",
    input: "Refund the 20 dollars of order 1042",
    toolResults: [{ tool: "refund_order", arguments: { orderId: 1042, amount: 20 }, output: { ok: true } }],
    expected: { calls: [{ tool: "refund_order", arguments: { orderId: 1042, amount: 20 } }], includes: ["1042"] },
  });

  const experiment = await evals.experiments.run({ datasetId: "refunds", repeat: 3 });
  console.log(experiment.status, experiment.summary);
  // </sample>
  expect(experiment).toMatchObject({ status: "completed", summary: { total: 3, passed: 3 } });
  expect(refund).not.toHaveBeenCalled();
  const [, sample] = readFileSync(import.meta.filename, "utf8").replaceAll("\r", "").match(/\/\/ <sample>\n([^]*?) *\/\/ <\/sample>/)!;
  expect(readFileSync(new URL("../README.md", import.meta.url), "utf8").replaceAll("\r", "")).toContain(sample!.replace(/^ {2}/gm, ""));
});
