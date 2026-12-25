// Compiled alone by tests/integration/public-imports.test.ts: a Beavory that registers Agents and no graphs.
import { expectTypeOf } from "vitest";
import { Agent } from "@beavory/core";
import { Beavory } from "@beavory/server";
import { BeavoryClient, type GraphClient } from "@beavory/client";

const beavory = new Beavory({ agents: [new Agent({ id: "support", model: { providerId: "p", modelId: "m" } })] });

declare module "@beavory/client" {
  interface Register { beavory: typeof beavory }
}

export function graphs(client: BeavoryClient, id: string): void {
  // @ts-expect-error no graph is registered as "nope"
  client.getGraph("nope");
  // As on the server, an id known only as a string gives the untyped handle.
  expectTypeOf(client.getGraph(id)).toEqualTypeOf<GraphClient>();
  // @ts-expect-error no Agent is registered as "nope"
  client.getAgent("nope");
}
