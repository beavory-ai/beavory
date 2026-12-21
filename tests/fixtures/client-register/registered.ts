// Compiled alone by tests/integration/public-imports.test.ts: the Register augmentation would type every client in a shared program.
import { expectTypeOf } from "vitest";
import { z } from "zod";
import { Agent, defineTool } from "@tessar/core";
import { END, Graph, MemoryGraphStore, defineNodeInterruption, last } from "@tessar/graph";
import { Tessar } from "@tessar/server";
import { TessarClient, type JsonValue } from "@tessar/client";

const approve = defineTool({
  name: "approve",
  description: "Ask a person",
  inputSchema: z.object({ amount: z.number() }),
  progressSchema: z.object({ pct: z.number() }),
  outputSchema: z.object({ at: z.date() }),
  payloadSchema: z.object({ amount: z.number() }),
  responseSchema: z.object({ ok: z.boolean() }),
  execute: () => ({ at: new Date() }),
});
const support = new Agent({
  id: "support",
  model: { providerId: "p", modelId: "m" },
  contextSchema: z.object({ tenantId: z.string() }),
  tools: { approve },
});
const review = defineNodeInterruption({
  id: "review",
  version: 1,
  payloadSchema: z.object({ text: z.string() }),
  responseSchema: z.object({ ok: z.boolean().default(true) }),
  resolve: answer => ({ approved: answer.ok }),
});
const triage = new Graph({ id: "triage", state: { q: last(z.string()), approved: last(z.boolean().optional()) }, contextSchema: z.object({ region: z.string().optional() }) })
  .node("ask", (_state, ctx) => ctx.suspend(review, { text: "?" })).edge("ask", END).start("ask").interruption(review);
const billing = new Graph({ id: "billing", state: { total: last(z.number()) }, contextSchema: z.object({ currency: z.string() }) })
  .node("sum", () => ({})).edge("sum", END).start("sum");
const tessar = new Tessar({
  agents: [support],
  graphs: [{ graph: triage, store: new MemoryGraphStore() }, { graph: billing, store: new MemoryGraphStore() }],
});

declare module "@tessar/client" {
  interface Register { tessar: typeof tessar }
}

export async function agents(client: TessarClient): Promise<void> {
  const agent = client.getAgent("support");
  // @ts-expect-error support's contextSchema requires tenantId
  await agent.generate("hi");
  // @ts-expect-error tenantId is a string
  await agent.generate("hi", { context: { tenantId: 1 } });
  await agent.stream("hi", { context: { tenantId: "t" } });
  const outcome = await agent.generate("hi", { context: { tenantId: "t" } });
  expectTypeOf(outcome.output).toEqualTypeOf<JsonValue | null>();
  const interrupt = outcome.interrupt;
  if (interrupt?.definitionId === "approve") {
    expectTypeOf(interrupt.kind).toEqualTypeOf<"tool-result">();
    expectTypeOf(interrupt.payload).toEqualTypeOf<{ amount: number } | null>();
    expectTypeOf(interrupt.response).toEqualTypeOf<{ ok: boolean } | null>();
    expectTypeOf(interrupt.createdAt).toEqualTypeOf<string>();
    // A resume needs no context: the stored one is kept.
    await agent.generate({ resume: { interrupt, value: { ok: true } } });
    // @ts-expect-error the answer is the responseSchema's input
    await agent.generate({ resume: { interrupt, value: { ok: "yes" } } });
  }
  // @ts-expect-error no Agent is registered as "nope"
  client.getAgent("nope");

  const session = await agent.sessions.create();
  // @ts-expect-error a follow-up takes support's context
  await session.followUp("hi");
  await session.followUp("hi", { context: { tenantId: "t" } });
  const state = await session.state.get();
  const tool = state.tools[0];
  if (tool?.toolName === "approve") {
    expectTypeOf(tool.progress).toEqualTypeOf<{ pct: number } | null>();
    expectTypeOf(tool.output).toEqualTypeOf<{ at: string } | null>();
  }
  if (state.interrupt) await session.resume({ interrupt: state.interrupt, value: { ok: false } });
  for await (const event of await session.state.stream())
    expectTypeOf(event.payload.state.interrupt).toEqualTypeOf<typeof state.interrupt>();
}

export async function graphs(client: TessarClient): Promise<void> {
  const graph = client.getGraph("triage");
  const outcome = await graph.run({ q: "x" });
  // @ts-expect-error q is a string
  await graph.run({ q: 1 });
  // @ts-expect-error region is a string
  await graph.run({ q: "x" }, { context: { region: 1 } });
  expectTypeOf(outcome.state).toEqualTypeOf<{ q: string; approved: boolean | undefined }>();
  const interrupt = outcome.interrupts[0]!;
  expectTypeOf(interrupt.definitionId).toEqualTypeOf<"review">();
  expectTypeOf(interrupt.payload).toEqualTypeOf<{ text: string }>();
  await graph.run({ resume: { runId: outcome.runId, answers: [{ interrupt, value: {} }] } });
  // @ts-expect-error ok is a boolean
  await graph.run({ resume: { runId: outcome.runId, answers: [{ interrupt, value: { ok: 1 } }] } });
  for await (const event of await graph.stream({ q: "x" }))
    if (event.type === "graph.end") expectTypeOf(event.outcome).toEqualTypeOf<typeof outcome>();
  // @ts-expect-error billing's contextSchema requires currency
  await client.getGraph("billing").run({ total: 1 });
  await client.getGraph("billing").run({ total: 1 }, { context: { currency: "EUR" } });
  // @ts-expect-error no graph is registered as "nope"
  client.getGraph("nope");
}
