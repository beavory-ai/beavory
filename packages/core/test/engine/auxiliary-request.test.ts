import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  Agent,
  AssistantMessage,
  Controller,
  HumanMessage,
  MessageCodec,
  buildInstruction,
  type JsonObject,
  type ModelAdapter,
  type ModelChunk,
  type ModelRequest,
} from "../../src/index.js";

class OptionsFixture implements ModelAdapter {
  readonly ref = { providerId: "options", modelId: "fixture" };
  readonly options = { temperature: 0.2, store: false };
  readonly requests: ModelRequest[] = [];
  constructor(
    private readonly auxiliary: () => ModelChunk[] = () => [
      {
        type: "response",
        response: { message: MessageCodec.encode(new AssistantMessage("aux")) },
      },
    ],
  ) { }
  validate() { }
  async *stream(request: ModelRequest): AsyncIterable<ModelChunk> {
    this.requests.push(request);
    if (this.requests.length > 1) {
      yield* this.auxiliary();
      return;
    }
    yield {
      type: "response",
      response: { message: MessageCodec.encode(new AssistantMessage("main")) },
    };
  }
}

async function run(
  model: OptionsFixture,
  options: JsonObject | undefined,
  extra: Partial<ModelRequest> = {},
  outputSchema?: z.ZodType,
): Promise<{ error?: unknown; status: string }> {
  let error: unknown;
  const agent = new Agent({ id: randomUUID(), model });
  const controller = new Controller({
    id: randomUUID(),
    agent,
    plugins: [
      {
        id: "auxiliary",
        setup(beavory) {
          beavory.hook("turn.decision", async (_event, ctx) => {
            try {
              for await (const _chunk of ctx.models.stream({
                model: model.ref,
                instructions: buildInstruction([]),
                messages: [],
                tools: [],
                ...(options ? { options } : {}),
                ...extra,
              })) {
                /* Consume the auxiliary call. */
              }
            } catch (caught) {
              error = caught;
            }
          });
        },
      },
    ],
  });
  await controller.initialize();
  try {
    // The fixture's text is not JSON: no repair turn, so the request count stays one primary and one auxiliary.
    const result = await agent.generate("hello", { outputSchema, limits: { outputRetries: 0 } });
    return { error, status: result.status };
  } finally {
    await controller.dispose();
  }
}

it("merges the adapter's default options under auxiliary request options", async () => {
  const model = new OptionsFixture();
  await run(model, { temperature: 0.7 });
  expect(model.requests[1]!.options).toEqual({ temperature: 0.7, store: false });
});

it("applies the adapter's default options when an auxiliary request has none", async () => {
  const model = new OptionsFixture();
  await run(model, undefined);
  expect(model.requests[1]!.options).toEqual({ temperature: 0.2, store: false });
});

it("sends the output a plugin sets on its own auxiliary request", async () => {
  const model = new OptionsFixture();
  const output = { name: "summary", jsonSchema: { type: "object" } };
  await run(model, undefined, { output });
  expect(model.requests).toHaveLength(2);
  expect(model.requests[1]!.output).toEqual(output);
});

it("does not give an auxiliary request the Agent's output", async () => {
  const model = new OptionsFixture();
  await run(model, undefined, {}, z.object({ answer: z.string() }));
  expect(model.requests).toHaveLength(2);
  expect(model.requests[0]!.output).toMatchObject({ name: "output" });
  expect(model.requests[1]).not.toHaveProperty("output");
});

it("rejects runtime fields in auxiliary request options", async () => {
  const model = new OptionsFixture();
  const result = await run(model, { apiKey: "secret" });
  expect(result.error).toMatchObject({ code: "UnsupportedOption" });
  expect(model.requests).toHaveLength(1);
});

it("fails an auxiliary stream that ends without a response", async () => {
  const model = new OptionsFixture(() => []);
  const result = await run(model, undefined);
  expect(result.error).toMatchObject({ code: "ProviderError" });
});

it("fails an auxiliary response that is not an assistant message", async () => {
  const model = new OptionsFixture(() => [
    {
      type: "response",
      response: { message: MessageCodec.encode(new HumanMessage("wrong")) },
    },
  ]);
  const result = await run(model, undefined);
  expect(result.error).toMatchObject({ code: "ProviderError" });
});
