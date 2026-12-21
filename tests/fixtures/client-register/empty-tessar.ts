// Compiled alone by tests/integration/public-imports.test.ts: a Register naming a Tessar with nothing registered.
import { expectTypeOf } from "vitest";
import { Tessar } from "@tessar/server";
import { TessarClient, type GenerateResult, type GraphOutcomeData, type JsonObject, type JsonValue } from "@tessar/client";

const tessar = new Tessar({});

declare module "@tessar/client" {
  interface Register { tessar: typeof tessar }
}

export async function untyped(client: TessarClient, id: string): Promise<void> {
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
