import { expectTypeOf, test } from "vitest";
import { z } from "zod";
import {
  Agent,
  Controller,
  defineInterruption,
  createTool,
  type AgentEvent,
  type AgentState,
  type InterruptOf,
  type InterruptionMap,
  type InterruptRecord,
  type JsonValue,
  type ModelRef,
  type ResumeTarget,
  type Tool,
  type ToolExecutionContext,
  type ToolMap,
  type ToolNameOf,
} from "../src/index.js";

// Nothing here runs: each check builds its values inside a function that is never called.
const model: ModelRef = { providerId: "p", modelId: "m" };
const approval = defineInterruption({
  id: "approval",
  version: 1,
  responseSchema: z.object({ ok: z.boolean() }),
  payloadSchema: z.object({ question: z.string() }),
  resolve: () => ({ decision: "allow" as const }),
});
const search = createTool({
  name: "search",
  description: "Search",
  inputSchema: z.object({}),
  outputSchema: z.object({ hits: z.number() }),
  responseSchema: z.object({ query: z.string() }),
  execute: (_input, ctx) => {
    expectTypeOf(ctx.suspend).parameters.toEqualTypeOf<[]>();
    if (false) {
      // @ts-expect-error search declares no payloadSchema, so suspend takes no payload
      ctx.suspend({});
    }
    return { hits: 0 };
  },
});
// Declaration merging is global to the program: every typed Agent compiled with this file lists these entries.
declare module "@beavory/core" {
  interface InterruptionMap {
    approval: typeof approval;
  }
  interface ToolMap {
    search: typeof search;
  }
}
const lookup = createTool({
  name: "lookup",
  description: "Look up",
  inputSchema: z.object({}),
  progressSchema: z.object({ pct: z.number() }),
  outputSchema: z.object({ n: z.number() }),
  execute: (_input, ctx) => {
    expectTypeOf(ctx.progress).parameter(0).toEqualTypeOf<{ pct: number }>();
    // @ts-expect-error lookup declares no responseSchema, so it cannot suspend
    void ctx.suspend;
    return { n: 1 };
  },
});
const refund = createTool({
  name: "refund",
  description: "Refund",
  inputSchema: z.object({}),
  payloadSchema: z.object({ amount: z.number() }),
  responseSchema: z.object({ approved: z.boolean(), note: z.string().default("") }),
  execute: (_input, ctx) => {
    // @ts-expect-error refund declares no progressSchema, so it has no progress
    void ctx.progress;
    expectTypeOf(ctx.suspend).parameter(0).toEqualTypeOf<{ amount: number }>();
    return ctx.suspend({ amount: 5 });
  },
  resume: (response) => {
    expectTypeOf(response).toEqualTypeOf<{ approved: boolean; note: string }>();
    return "done";
  },
});
const shop = () => new Agent({ id: "shop", model, tools: { lookup, refund } });
type Shop = ReturnType<typeof shop>;

test("plugins handle the untyped tool context", () => {
  expectTypeOf<ToolExecutionContext["progress"]>().parameter(0).toEqualTypeOf<JsonValue>();
  expectTypeOf<ToolExecutionContext["suspend"]>().parameters.toEqualTypeOf<[payload?: JsonValue]>();
});

// The ToolMap entries with a responseSchema, wherever in the program they are declared.
type ResumableToolMapName = {
  [K in keyof ToolMap]: ToolMap[K] extends Tool<any, infer R, any, any, any, any, any> ? ([R] extends [z.ZodType] ? K : never) : never;
}[keyof ToolMap];

test("InterruptOf lists each resumable tool and each declared interruption", () => {
  // keyof InterruptionMap and ResumableToolMapName: this file's "approval" and "search", and the entries other packages of
  // the test program declare.
  expectTypeOf<InterruptOf<Shop>["definitionId"]>().toEqualTypeOf<"refund" | ResumableToolMapName | keyof InterruptionMap>();
  void ((i: InterruptOf<Shop>) => {
    if (i.definitionId === "refund") {
      expectTypeOf(i.kind).toEqualTypeOf<"tool-result">();
      expectTypeOf(i.payload).toEqualTypeOf<{ amount: number } | null>();
      expectTypeOf(i.response).toEqualTypeOf<{ approved: boolean; note: string } | null>();
    }
    if (i.definitionId === "search") {
      expectTypeOf(i.kind).toEqualTypeOf<"tool-result">();
      expectTypeOf(i.payload).toEqualTypeOf<null>();
    }
    if (i.definitionId === "approval") {
      expectTypeOf(i.kind).toEqualTypeOf<"decision">();
      expectTypeOf(i.payload).toEqualTypeOf<{ question: string } | null>();
      expectTypeOf(i.response).toEqualTypeOf<{ ok: boolean } | null>();
    }
  });
  // An untyped Agent keeps the stored record.
  expectTypeOf<InterruptOf<Agent>>().toEqualTypeOf<InterruptRecord>();
});

test("an Agent without tools lists the declared ones; a bare Tool is not resumable", () => {
  void (() => {
    const plain = new Agent({ id: "plain", model });
    expectTypeOf<ToolNameOf<typeof plain>>().toEqualTypeOf<keyof ToolMap>();
    expectTypeOf<InterruptOf<typeof plain>["definitionId"]>().toEqualTypeOf<ResumableToolMapName | keyof InterruptionMap>();
    const bare: Tool = refund;
    const wrapped = new Agent({ id: "wrapped", model, tools: { bare } });
    expectTypeOf<InterruptOf<typeof wrapped>["definitionId"]>().toEqualTypeOf<ResumableToolMapName | keyof InterruptionMap>();
  });
});

test("a resume answers the interrupt it names", () => {
  void (async () => {
    const agent = shop();
    const { interrupt } = await agent.generate("hi");
    if (interrupt?.definitionId === "refund") {
      // The response schema's input: `note` has a default.
      void agent.generate({ resume: { interrupt, value: { approved: true } } });
      // @ts-expect-error approval's answer does not answer refund
      void agent.generate({ resume: { interrupt, value: { ok: true } } });
      // @ts-expect-error id applies only to new executions
      void agent.generate({ resume: { interrupt, value: { approved: true } } }, { id: "s" });
      const session = await new Controller({ id: "c", agent }).createSession();
      void session.resume({ interrupt, value: { approved: true } });
      // @ts-expect-error approval's answer does not answer refund
      void session.resume({ interrupt, value: { ok: true } });
    }
    // @ts-expect-error an id alone does not say which answer it takes
    void agent.generate({ resume: { interrupt: { id: "i", threadId: "t" }, value: { approved: true } } });
    // An untyped Agent takes any JSON answer.
    const answer: ResumeTarget<Agent> = { interrupt: { id: "i", threadId: "t" }, value: { any: 1 } };
    void answer;
  });
});

test("state, events and outcome carry the tools' schema types", () => {
  // keyof ToolMap: "search" and the tools other packages of the test program declare.
  expectTypeOf<AgentState<Shop>["tools"][number]["toolName"]>().toEqualTypeOf<"lookup" | "refund" | keyof ToolMap>();
  void ((tool: AgentState<Shop>["tools"][number]) => {
    if (tool.toolName === "lookup") {
      expectTypeOf(tool.progress).toEqualTypeOf<{ pct: number } | null>();
      expectTypeOf(tool.output).toEqualTypeOf<{ n: number } | null>();
    }
    if (tool.toolName === "refund") {
      expectTypeOf(tool.progress).toEqualTypeOf<null>();
      expectTypeOf(tool.output).toEqualTypeOf<JsonValue | null>();
    }
    if (tool.toolName === "search") expectTypeOf(tool.output).toEqualTypeOf<{ hits: number } | null>();
  });
  void ((event: AgentEvent<Shop>) => {
    if (event.type === "tool.start") expectTypeOf(event.payload.toolName).toEqualTypeOf<"lookup" | "refund" | keyof ToolMap>();
    if (event.type === "tool.progress" && event.payload.toolName === "lookup")
      expectTypeOf(event.payload.progress).toEqualTypeOf<{ pct: number }>();
    if (event.type === "tool.end" && event.payload.toolName === "lookup")
      expectTypeOf(event.payload.output).toEqualTypeOf<{ n: number } | null>();
  });
  void (async () => {
    const agent = shop();
    type Interrupt = Awaited<ReturnType<typeof agent.generate>>["interrupt"];
    expectTypeOf<Interrupt>().toEqualTypeOf<InterruptOf<Shop> | null>();
    expectTypeOf<Extract<AgentEvent<Shop>, { type: "stream.suspended" }>["payload"]["interrupt"]>().toEqualTypeOf<Interrupt>();
    expectTypeOf<AgentState<Shop>["interrupt"]>().toEqualTypeOf<Interrupt>();
  });
});

test("a Thread from a typed Session returns typed records", () => {
  void (async () => {
    const session = await new Controller({ id: "c", agent: shop() }).createSession();
    const thread = await session.thread.create();
    expectTypeOf(await thread.getInterrupt("i")).toEqualTypeOf<InterruptOf<Shop> | null>();
    expectTypeOf((await thread.listInterrupts()).items[0]!).toEqualTypeOf<InterruptOf<Shop>>();
    const record = (await thread.listToolExecutions()).items[0]!;
    if (record.toolName === "lookup") expectTypeOf(record.output).toEqualTypeOf<{ n: number } | null>();
  });
});
