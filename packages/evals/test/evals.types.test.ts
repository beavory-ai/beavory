import { Agent } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { expect, it } from "vitest";
import { Evals, MemoryEvalStore } from "../src/index.js";

it("takes only its agents' ids", () => {
  const agents = [new Agent({ id: "typed-support", model: new MockModel([]) }), new Agent({ id: "typed-sales", model: new MockModel([]) })] as const;
  const evals = new Evals({ store: new MemoryEvalStore(), agents, realTools: { "typed-support": [] } });
  const checked = () => {
    void evals.datasets.create({ agentId: "typed-sales" });
    // @ts-expect-error an agent that Evals does not have
    void evals.datasets.create({ agentId: "other" });
    // @ts-expect-error an agent that Evals does not have
    new Evals({ store: new MemoryEvalStore(), agents, realTools: { other: [] } });
  };
  expect(checked).toBeTypeOf("function");
});
