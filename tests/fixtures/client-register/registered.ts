// Compiled alone by tests/integration/public-imports.test.ts: the Register augmentation would type every client in a shared program.
import { expectTypeOf } from "vitest";
import { z } from "zod";
import { Agent, createTool, type AgentOutcome } from "@beavory/core";
import { END, Graph, MemoryGraphStore, defineNodeInterruption, last } from "@beavory/graph";
import { Beavory } from "@beavory/server";
import { BeavoryClient, type JsonValue, type Serialized } from "@beavory/client";

const approve = createTool({
  name: "approve",
  description: "Ask a person",
  inputSchema: z.object({ amount: z.number() }),
  progressSchema: z.object({ pct: z.number() }),
  outputSchema: z.object({ at: z.date() }),
  payloadSchema: z.object({ amount: z.number() }),
  responseSchema: z.object({ ok: z.boolean() }),
  execute: () => ({ at: new Date() }),
});
// Its answer's input (n optional) differs from its output (n set).
const count = createTool({
  name: "count",
  description: "Ask for a number",
  inputSchema: z.object({}),
  responseSchema: z.object({ n: z.number().default(1) }),
  execute: () => "counted",
});
const support = new Agent({
  id: "support",
  model: { providerId: "p", modelId: "m" },
  contextSchema: z.object({ tenantId: z.string() }),
  tools: { approve, count },
});
const plain = new Agent({ id: "plain", model: { providerId: "p", modelId: "m" } });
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
const open = new Graph({ id: "open", state: { q: last(z.string()) } }).node("n", () => ({})).edge("n", END).start("n");
const beavory = new Beavory({
  agents: [support, plain],
  graphs: [{ graph: triage, store: new MemoryGraphStore() }, { graph: billing, store: new MemoryGraphStore() }, { graph: open, store: new MemoryGraphStore() }],
});

declare module "@beavory/client" {
  interface Register { beavory: typeof beavory }
}

export async function agents(client: BeavoryClient): Promise<void> {
  const agent = client.getAgent("support");
  // @ts-expect-error support's contextSchema requires tenantId
  await agent.generate("hi");
  // @ts-expect-error tenantId is a string
  await agent.generate("hi", { context: { tenantId: 1 } });
  await agent.stream("hi", { context: { tenantId: "t" } });
  const outcome = await agent.generate("hi", { context: { tenantId: "t" } });
  expectTypeOf(outcome).toEqualTypeOf<Serialized<AgentOutcome<typeof support>>>();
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
    // @ts-expect-error count's answer does not answer approve
    await agent.generate({ resume: { interrupt, value: { n: 2 } } });
  }
  if (interrupt?.definitionId === "count") {
    expectTypeOf(interrupt.payload).toEqualTypeOf<null>();
    expectTypeOf(interrupt.response).toEqualTypeOf<{ n: number } | null>();
    await agent.generate({ resume: { interrupt, value: {} } });
  }
  // @ts-expect-error no Agent is registered as "nope"
  client.getAgent("nope");
  // An Agent without a contextSchema takes any JSON context, and none.
  await client.getAgent("plain").generate("hi");
  await client.getAgent("plain").generate("hi", { context: { any: 1 } });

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
  if (state.interrupt?.definitionId === "approve") await session.resume({ interrupt: state.interrupt, value: { ok: false } });
  for await (const event of await session.state.stream())
    expectTypeOf(event.payload.state.interrupt).toEqualTypeOf<typeof state.interrupt>();
}

export async function graphs(client: BeavoryClient): Promise<void> {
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
  // @ts-expect-error a run's input takes only state keys
  await graph.run({ q: "x", extra: 1 });
  // A graph without a contextSchema takes no context.
  await client.getGraph("open").run({ q: "x" });
  await client.getGraph("open").stream({ q: "x" });
  // @ts-expect-error open has no contextSchema
  await client.getGraph("open").run({ q: "x" }, { context: {} });
}

export async function anyId(client: BeavoryClient, id: string): Promise<void> {
  // An id known only as a string, from listAgents() say, may name any registered Agent or graph.
  const agents = await client.listAgents();
  const agent = client.getAgent(agents[0]!.id);
  const outcome = await agent.generate("hi", { context: { tenantId: "t" } });
  if (outcome.interrupt?.definitionId === "approve") await agent.generate({ resume: { interrupt: outcome.interrupt, value: { ok: true } } });
  const run = await client.getGraph(id).run({ q: "x" }, { context: { region: "eu" } });
  expectTypeOf(run.graphId).toEqualTypeOf<string>();
}
