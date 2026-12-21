// Compiled alone by tests/integration/public-imports.test.ts: a Tessar that registers Agents and no graphs.
import { expectTypeOf } from "vitest";
import { Agent } from "@tessar/core";
import { Tessar } from "@tessar/server";
import { TessarClient, type GraphClient } from "@tessar/client";

const tessar = new Tessar({ agents: [new Agent({ id: "support", model: { providerId: "p", modelId: "m" } })] });

declare module "@tessar/client" {
  interface Register { tessar: typeof tessar }
}

export function graphs(client: TessarClient, id: string): void {
  // @ts-expect-error no graph is registered as "nope"
  client.getGraph("nope");
  // As on the server, an id known only as a string gives the untyped handle.
  expectTypeOf(client.getGraph(id)).toEqualTypeOf<GraphClient>();
  // @ts-expect-error no Agent is registered as "nope"
  client.getAgent("nope");
}
