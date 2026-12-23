// Compiled alone by tests/integration/public-imports.test.ts: an Agent whose id is only a string matches every id.
import { expectTypeOf } from "vitest";
import { z } from "zod";
import { Agent } from "@tessar/core";
import { Tessar } from "@tessar/server";
import { TessarClient, type JsonValue } from "@tessar/client";

const model = { providerId: "p", modelId: "m" };
const support = new Agent({ id: "support", model, contextSchema: z.object({ tenantId: z.string() }) });
const generated = new Agent({ id: String(Math.random()), model });
const tessar = new Tessar({ agents: [support, generated] });

declare module "@tessar/client" {
  interface Register { tessar: typeof tessar }
}

export async function anyId(client: TessarClient): Promise<void> {
  expectTypeOf(client.getAgent).parameter(0).toEqualTypeOf<string>();
  expectTypeOf((await client.getAgent("any").generate("hi")).output).toEqualTypeOf<JsonValue | null>();
  // @ts-expect-error support's contextSchema requires tenantId
  await client.getAgent("support").generate("hi");
  await client.getAgent("support").generate("hi", { context: { tenantId: "t" } });
}
