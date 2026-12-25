import { expectTypeOf, test } from "vitest";
import { z } from "zod";
import {
  Agent,
  Controller,
  createTool,
  stream as streamEvents,
  type AgentOutcome,
  type AgentState,
  type PartialOutput,
  type ExecutionReceipt,
  type JsonValue,
  type ModelRef,
} from "../src/index.js";

// Nothing here runs: each check builds its values inside a function that is never called.
const model: ModelRef = { providerId: "p", modelId: "m" };
const outputSchema = z.object({ k: z.boolean() });
const contextSchema = z.object({ tenantId: z.string() });
const approve = createTool({
  name: "approve",
  description: "Approve",
  inputSchema: z.object({}),
  responseSchema: z.object({ ok: z.boolean() }),
  execute: () => "ok",
});

test("generate types output from the call's outputSchema, null without one", () => {
  void (async () => {
    const agent = new Agent({ id: "out", model });
    const typed = await agent.generate("q", { outputSchema: z.object({ k: z.boolean() }) });
    expectTypeOf(typed.output).toEqualTypeOf<{ k: boolean } | null>();
    const plain = await agent.generate("q");
    expectTypeOf(plain.output).toEqualTypeOf<null>();
    const noSchema = await agent.generate("q", { limits: { maxTurns: 2 } });
    expectTypeOf(noSchema.output).toEqualTypeOf<null>();
    const list = await agent.generate("q", { outputSchema: z.array(z.string()) });
    expectTypeOf(list.output).toEqualTypeOf<string[] | null>();
    const level = await agent.generate("q", { outputSchema: z.enum(["low", "high"]) });
    expectTypeOf(level.output).toEqualTypeOf<"low" | "high" | null>();
    // An optional root that parses to undefined is stored as null.
    const maybe = await agent.generate("q", { outputSchema: z.string().optional() });
    expectTypeOf(maybe.output).toEqualTypeOf<string | null>();
    // The output side of a transform, not its input.
    const counted = await agent.generate("q", { outputSchema: z.string().transform((value) => value.length) });
    expectTypeOf(counted.output).toEqualTypeOf<number | null>();
    // A schema the compiler cannot see, and AgentOutcome, which does not know the call: any JSON.
    const unknownSchema = await agent.generate("q", { outputSchema: z.object({}) as z.ZodType });
    expectTypeOf(unknownSchema.output).toEqualTypeOf<JsonValue | null>();
    const maybeSchema = await agent.generate("q", { outputSchema: undefined as z.ZodType | undefined });
    expectTypeOf(maybeSchema.output).toEqualTypeOf<JsonValue | null>();
    // z.any() and z.unknown() say nothing either: the stored output is JSON.
    expectTypeOf((await agent.generate("q", { outputSchema: z.any() })).output).toEqualTypeOf<JsonValue | null>();
    expectTypeOf((await agent.generate("q", { outputSchema: z.unknown() })).output).toEqualTypeOf<JsonValue | null>();
    expectTypeOf<AgentOutcome<typeof agent>["output"]>().toEqualTypeOf<JsonValue | null>();
  });
});

test("a stream's state, events and outcome share the call's output type", () => {
  void (async () => {
    const agent = new Agent({ id: "out-stream", model });
    const outcome = await agent.generate("q", { outputSchema });
    for await (const event of agent.stream("q", { outputSchema })) {
      // Parity pin: stream.end and generate carry one outcome type.
      if (event.type === streamEvents.end) {
        expectTypeOf(event.payload.output).toEqualTypeOf<{ k: boolean } | null>();
        expectTypeOf(event.payload).toEqualTypeOf(outcome);
      }
      if (event.type === "state.changed") {
        expectTypeOf(event.payload.state.output).toEqualTypeOf<{ k?: boolean } | { k: boolean } | null>();
        expectTypeOf<{}>().toExtend<typeof event.payload.state.output>();
        expectTypeOf<{ k: true }>().toExtend<typeof event.payload.state.output>();
      }
    }
    const plain = agent.stream("q");
    for await (const event of plain)
      if (event.type === "state.changed") expectTypeOf(event.payload.state.output).toEqualTypeOf<null>();
  });
});

test("the streaming partial is the model's JSON (input side, strings cut short), the final value the output", () => {
  void (async () => {
    const agent = new Agent({ id: "out-partial", model });
    // The partial holds the raw string "abc"; only the completed value is transformed.
    for await (const event of agent.stream("q", { outputSchema: z.string().transform((value) => value.length) }))
      if (event.type === "state.changed") expectTypeOf(event.payload.state.output).toEqualTypeOf<string | number | null>();
    // A partial enum value can be "bu" on its way to "bug".
    for await (const event of agent.stream("q", { outputSchema: z.object({ kind: z.enum(["bug", "question"]) }) }))
      if (event.type === "state.changed")
        expectTypeOf(event.payload.state.output).toEqualTypeOf<{ kind?: string } | { kind: "bug" | "question" } | null>();
    for await (const event of agent.stream("q", { outputSchema: z.any() }))
      if (event.type === "state.changed") expectTypeOf(event.payload.state.output).toEqualTypeOf<JsonValue | null>();
  });
});

test("PartialOutput makes every nested key optional and widens string literals, keeping other primitives", () => {
  expectTypeOf<PartialOutput<{ a: { b: string[] }; c: number; d: boolean }>>()
    .toEqualTypeOf<{ a?: { b?: string[] }; c?: number; d?: boolean }>();
  expectTypeOf<PartialOutput<{ a: "x" | "y" }[]>>().toEqualTypeOf<{ a?: string }[]>();
  expectTypeOf<PartialOutput<1 | true>>().toEqualTypeOf<1 | true>();
  expectTypeOf<PartialOutput<never>>().toEqualTypeOf<never>();
  // Without a call: the state's output stays any JSON.
  expectTypeOf<AgentState<Agent>["output"]>().toEqualTypeOf<JsonValue | null>();
});

test("continuations type output from the schema they pass again", () => {
  void (async () => {
    const agent = new Agent({ id: "out-resume", model, tools: { approve } });
    const first = await agent.generate("q", { outputSchema });
    if (first.interrupt?.definitionId !== "approve") return;
    const resumed = await agent.generate({ resume: { interrupt: first.interrupt, value: { ok: true } } }, { outputSchema });
    expectTypeOf(resumed.output).toEqualTypeOf<{ k: boolean } | null>();
    const recovered = await agent.generate({ recover: { threadId: "t", streamId: "s" } }, { outputSchema });
    expectTypeOf(recovered.output).toEqualTypeOf<{ k: boolean } | null>();
    const bare = await agent.generate({ recover: { threadId: "t", streamId: "s" } });
    expectTypeOf(bare.output).toEqualTypeOf<null>();
    // @ts-expect-error outputSchema takes a Zod schema
    void agent.generate("q", { outputSchema: { type: "object" } });
  });
});

test("Session calls take outputSchema and return receipts; the shared state keeps any JSON", () => {
  void (async () => {
    const agent = new Agent({ id: "out-session", model, tools: { approve } });
    const session = await new Controller({ id: "out-session", agent }).createSession();
    expectTypeOf(await session.followUp("q", { outputSchema })).toEqualTypeOf<ExecutionReceipt>();
    expectTypeOf(await session.recover({ streamId: "s", outputSchema })).toEqualTypeOf<ExecutionReceipt>();
    const interrupt = session.state.get().interrupt;
    if (interrupt?.definitionId === "approve")
      expectTypeOf(await session.resume({ interrupt, value: { ok: true }, outputSchema })).toEqualTypeOf<ExecutionReceipt>();
    // One state serves every call of the Session, so its output is not narrowed by one call's schema.
    expectTypeOf(session.state.get().output).toEqualTypeOf<JsonValue | null>();
  });
});

class Support extends Agent<ModelRef, { approve: typeof approve }, typeof contextSchema> { }

test("a typed Agent subclass types the call's output", () => {
  void (async () => {
    const support = new Support({ id: "out-sub", model, contextSchema, tools: { approve } });
    const outcome = await support.generate("q", { context: { tenantId: "t" }, outputSchema });
    expectTypeOf(outcome.output).toEqualTypeOf<{ k: boolean } | null>();
    expectTypeOf(outcome).toExtend<AgentOutcome<Support>>();
    expectTypeOf((await support.generate("q", { context: { tenantId: "t" } })).output).toEqualTypeOf<null>();
    // @ts-expect-error context has a required key
    void support.generate("q", { outputSchema });
  });
});
