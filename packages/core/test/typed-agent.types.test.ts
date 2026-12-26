import { expectTypeOf, test } from "vitest";
import { z } from "zod";
import {
  Agent,
  Controller,
  createTool,
  type AgentEvent,
  type AgentOutcome,
  type AgentState,
  type ContextInput,
  type ContextOutput,
  type ExecutionHookContext,
  type HookContext,
  type JsonObject,
  type ModelRef,
  type PayloadOf,
  type ToolMap,
} from "../src/index.js";

// Nothing here runs: each check builds its values inside a function that is never called.
const model: ModelRef = { providerId: "p", modelId: "m" };
const contextSchema = z.object({ tenantId: z.string(), plan: z.enum(["free", "pro"]).default("free") });
const lookup = createTool({
  name: "lookup",
  description: "Look up",
  inputSchema: z.object({}),
  contextSchema: z.object({ tenantId: z.string() }),
  execute: (_input, ctx) => {
    expectTypeOf(ctx.context).toEqualTypeOf<{ tenantId: string }>();
    return "ok";
  },
});
const refund = createTool({
  name: "refund",
  description: "Refund",
  inputSchema: z.object({}),
  execute: (_input, ctx) => {
    // @ts-expect-error a tool without contextSchema gets no context
    void ctx.context;
    return "ok";
  },
});
const regional = createTool({
  name: "regional",
  description: "Needs a region",
  inputSchema: z.object({}),
  contextSchema: z.object({ region: z.string() }),
  execute: () => "ok",
});
// Tools plugins declare in ToolMap (typed-tools-interrupts.types.test.ts declares one) are listed with the Agent's own.
const typed = () => new Agent({ id: "support", model, contextSchema, tools: { lookup, refund } });
type Typed = ReturnType<typeof typed>;

test("calls take the context schema's input and require it when a key is required", () => {
  void (() => {
    const agent = typed();
    expectTypeOf<NonNullable<NonNullable<Parameters<typeof agent.generate>[1]>["context"]>>().toEqualTypeOf<{ tenantId: string; plan?: "free" | "pro" | undefined }>();
    void agent.generate("hi", { context: { tenantId: "t" } });
    // @ts-expect-error context has a required key, so the options are required
    void agent.generate("hi");
    // @ts-expect-error context has a required key
    void agent.stream("hi", {});
    // @ts-expect-error unknown context key
    void agent.generate("hi", { context: { tenant: "x" } });
    // A continuation keeps the stored context unless one is given.
    void agent.generate({ recover: { threadId: "t", streamId: "s" } });
    // @ts-expect-error a given continuation context is still checked
    void agent.generate({ recover: { threadId: "t", streamId: "s" } }, { context: { tenant: "x" } });
    const optional = new Agent({ id: "optional", model, contextSchema: z.object({ plan: z.string().optional() }) });
    void optional.generate("hi");
    const plain = new Agent({ id: "plain", model });
    void plain.generate("hi");
    void plain.generate("hi", { context: { any: 1 } });
  });
});

test("a tool must be satisfied by the Agent's context", () => {
  void (() => {
    // @ts-expect-error regional needs a region the Agent's context does not provide
    void new Agent({ id: "a", model, contextSchema, tools: { regional } });
    // @ts-expect-error an Agent without contextSchema provides no context
    void new Agent({ id: "b", model, tools: { lookup } });
    void new Agent({ id: "c", model, tools: { refund } });
  });
});

test("context aliases name the schema's input and output", () => {
  expectTypeOf<ContextInput<Typed>>().toEqualTypeOf<z.input<typeof contextSchema>>();
  expectTypeOf<ContextOutput<Typed>>().toEqualTypeOf<z.output<typeof contextSchema>>();
  expectTypeOf<ContextInput<Agent>>().toEqualTypeOf<JsonObject>();
  expectTypeOf<ContextOutput<Agent>>().toEqualTypeOf<JsonObject>();
});

test("outcome, events and state carry the Agent's types", () => {
  void (async () => {
    const agent = typed();
    expectTypeOf<Awaited<ReturnType<typeof agent.generate>>>().toEqualTypeOf<AgentOutcome<Typed>>();
    expectTypeOf<Extract<AgentEvent<Typed>, { type: "stream.end" }>["payload"]>().toEqualTypeOf<AgentOutcome<Typed>>();
    expectTypeOf<AgentOutcome<Typed>["tools"]>().toEqualTypeOf<AgentState<Typed>["tools"]>();
    expectTypeOf<AgentState<Typed>["tools"][number]["toolName"]>().toEqualTypeOf<"lookup" | "refund" | keyof ToolMap>();
    expectTypeOf<Extract<AgentEvent<Typed>, { type: "tool.end" }>["payload"]["toolName"]>().toEqualTypeOf<"lookup" | "refund" | keyof ToolMap>();
    expectTypeOf<Extract<AgentEvent<Typed>, { type: "state.changed" }>["payload"]["state"]>().toEqualTypeOf<AgentState<Typed>>();
    for await (const event of agent.stream("hi", { context: { tenantId: "t" } }))
      if (event.type === "tool.progress") expectTypeOf(event.payload.toolName).toEqualTypeOf<"lookup" | "refund" | keyof ToolMap>();
    // Uninstantiated, the parameters cover start and continuation inputs alike.
    expectTypeOf<Parameters<typeof agent.generate>>().toExtend<Parameters<typeof agent.stream>>();
    expectTypeOf<Parameters<typeof agent.stream>>().toExtend<Parameters<typeof agent.generate>>();
    // A typed Agent is still an Agent.
    const bare: Agent = agent;
    void bare;
  });
});

test("a Controller's Sessions take the Agent's context", () => {
  void (async () => {
    const controller = new Controller({ id: "c", agent: typed() });
    const session = await controller.createSession();
    void session.followUp("hi", { context: { tenantId: "t" } });
    // @ts-expect-error context has a required key
    void session.followUp("hi");
    // @ts-expect-error unknown context key
    void session.followUp("hi", { context: { tenant: "x" } });
    void session.recover({ streamId: "s" });
    // @ts-expect-error unknown context key
    void session.recover({ streamId: "s", context: { tenant: "x" } });
    expectTypeOf(session.state.get()).toEqualTypeOf<AgentState<Typed>>();
    session.subscribe((event) => {
      if (event.type === "stream.end") expectTypeOf(event.payload).toEqualTypeOf<AgentOutcome<Typed>>();
    });
    session.subscribe("tool.end", (event) => {
      expectTypeOf(event.payload.toolName).toEqualTypeOf<"lookup" | "refund" | keyof ToolMap>();
    });
  });
});

test("hooks read the execution context as JSON", () => {
  expectTypeOf<ExecutionHookContext["context"]>().toEqualTypeOf<JsonObject | null>();
  // Hooks outside an execution, such as thread.started, have no context.
  expectTypeOf<HookContext["context"]>().toEqualTypeOf<JsonObject | null | undefined>();
  expectTypeOf<PayloadOf<"stream.end">>().toEqualTypeOf<AgentOutcome<Agent>>();
});

const schema = z.object({ tenantId: z.string() });
class Plain extends Agent { }
class WithModel extends Agent<ModelRef> { }
class Support extends Agent<ModelRef, { refund: typeof refund }, typeof schema> { }

test("subclasses keep their call, outcome and Session types", () => {
  void (async () => {
    const plain = new Plain({ id: "plain-sub", model });
    void plain.generate("hi");
    void plain.stream("hi", { context: { any: 1 } });
    const withModel = new WithModel({ id: "model-sub", model });
    void withModel.stream("hi");
    expectTypeOf(withModel.getModel()).toEqualTypeOf<ModelRef>();
    const support = new Support({ id: "typed-sub", model, contextSchema: schema, tools: { refund } });
    void support.generate("hi", { context: { tenantId: "t" } });
    // @ts-expect-error context has a required key
    void support.generate("hi");
    // @ts-expect-error unknown context key
    void support.generate("hi", { context: { tenant: "x" } });
    expectTypeOf<ContextInput<Support>>().toEqualTypeOf<{ tenantId: string }>();
    expectTypeOf<Awaited<ReturnType<typeof support.generate>>>().toEqualTypeOf<AgentOutcome<Support>>();
    const bare: Agent = support;
    void bare;
    const session = await new Controller({ id: "typed-sub", agent: support }).createSession();
    void session.followUp("hi", { context: { tenantId: "t" } });
    // @ts-expect-error context has a required key
    void session.followUp("hi");
    expectTypeOf(session.state.get()).toEqualTypeOf<AgentState<Support>>();
    expectTypeOf<AgentState<Support>["tools"][number]["toolName"]>().toEqualTypeOf<"refund" | keyof ToolMap>();
    const plainSession = await new Controller({ id: "plain-sub", agent: plain }).createSession();
    void plainSession.followUp("hi");
    expectTypeOf(plainSession.state.get()).toEqualTypeOf<AgentState<Plain>>();
  });
});
