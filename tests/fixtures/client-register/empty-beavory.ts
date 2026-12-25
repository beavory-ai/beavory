// Compiled alone by tests/integration/public-imports.test.ts: a Register naming a Beavory with nothing registered.
import { expectTypeOf } from "vitest";
import { Beavory } from "@beavory/server";
import { BeavoryClient, type GenerateResult, type GraphOutcomeData, type JsonObject, type JsonValue } from "@beavory/client";

const beavory = new Beavory({});

declare module "@beavory/client" {
  interface Register { beavory: typeof beavory }
}

export async function untyped(client: BeavoryClient, id: string): Promise<void> {
  expectTypeOf(client.getAgent).parameter(0).toEqualTypeOf<string>();
  expectTypeOf(client.getGraph).parameter(0).toEqualTypeOf<string>();
  const agent = client.getAgent(id);
  const outcome = await client.getAgent("x").generate("hi");
  expectTypeOf(outcome).toEqualTypeOf<GenerateResult>();
  expectTypeOf(outcome.output).toEqualTypeOf<JsonValue | null>();
  expectTypeOf(outcome.interrupt).not.toBeNever();
  await agent.generate("hi", { context: { any: "json" } });
  if (outcome.interrupt) await agent.generate({ resume: { interrupt: outcome.interrupt, value: 1 } });
  const run = await client.getGraph("x").run({ any: "json" }, { context: {} });
  expectTypeOf(run).toEqualTypeOf<GraphOutcomeData>();
  expectTypeOf(run.state).toEqualTypeOf<JsonObject>();
}
