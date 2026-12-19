import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  Agent,
  Controller,
  HumanMessage,
  normalizeInstruction,
  type JsonObject,
  type ModelCallContext,
  type ModelRequest,
} from "@tessar/core";
import { OpenAIChat } from "../src/index.js";

type Protocol = "responses" | "chat-completions";
const jsonSchema: JsonObject = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
  additionalProperties: false,
};
const output = { name: "result", jsonSchema };
const ANSWER = '{"answer":"ok"}';
const REFUSAL = "I cannot help with that.";

function sse(lines: string[]) {
  return new Response(lines.join(""), {
    headers: { "Content-Type": "text/event-stream" },
  });
}
function responsesEvents(events: { type: string }[]) {
  return sse(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
}
function responsesMessage(content: object) {
  return [{ type: "message", id: "m1", status: "completed", role: "assistant", content: [content] }];
}
function responsesCompleted(content: object) {
  return responsesEvents([
    {
      type: "response.completed",
      response: { id: "r1", status: "completed", output: responsesMessage(content), usage: null },
    } as { type: string },
  ]);
}
function chatChunks(delta: object, finish: string) {
  const chunk = (d: object, finish_reason: string | null) => ({
    id: "c1",
    object: "chat.completion.chunk",
    model: "fixture",
    created: 1,
    choices: [{ index: 0, delta: d, finish_reason, logprobs: null }],
  });
  return sse([
    `data: ${JSON.stringify(chunk({ role: "assistant", ...delta }, null))}\n\n`,
    `data: ${JSON.stringify(chunk({}, finish))}\n\n`,
    "data: [DONE]\n\n",
  ]);
}
/** A JSON answer in the selected protocol. */
function answer(api: Protocol, text = ANSWER) {
  return api === "responses"
    ? responsesCompleted({ type: "output_text", text, annotations: [] })
    : chatChunks({ content: text }, "stop");
}

function fixture(api: Protocol, options: object = {}, reply: () => Response = () => answer(api)) {
  const sent: any[] = [];
  const model = new OpenAIChat({
    api,
    apiKey: "test",
    model: "fixture",
    maxRetries: 0,
    ...options,
    fetch: async (_url: unknown, init?: RequestInit) => {
      sent.push(JSON.parse(init!.body as string));
      return reply();
    },
  } as ConstructorParameters<typeof OpenAIChat>[0]);
  const request: ModelRequest = {
    model: model.ref,
    instructions: normalizeInstruction(""),
    messages: [new HumanMessage("hi")],
    tools: [],
  };
  return { model, request, sent };
}

async function consume(
  model: OpenAIChat<Protocol>,
  request: ModelRequest,
  context: ModelCallContext = { signal: new AbortController().signal },
) {
  for await (const _chunk of model.stream(request, context)) {
    /* Consume SDK output. */
  }
}

const NATIVE_KEY = { responses: "text", "chat-completions": "response_format" } as const;
function nativeField(api: Protocol, strict: boolean) {
  return api === "responses"
    ? { format: { type: "json_schema", name: "result", schema: jsonSchema, strict } }
    : { type: "json_schema", json_schema: { name: "result", schema: jsonSchema, strict } };
}

for (const api of ["responses", "chat-completions"] as const) {
  const key = NATIVE_KEY[api];

  it(`${api} sends output as the native JSON Schema field, strict by default`, async () => {
    const f = fixture(api);
    await consume(f.model, { ...f.request, output });
    expect(f.sent[0][key]).toEqual(nativeField(api, true));

    const relaxed = fixture(api, { strictOutput: false });
    await consume(relaxed.model, { ...relaxed.request, output });
    expect(relaxed.sent[0][key]).toEqual(nativeField(api, false));
    // withModel keeps the connection's setting.
    const other = relaxed.model.withModel("other");
    await consume(other, { ...relaxed.request, model: other.ref, output });
    expect(relaxed.sent[1][key]).toEqual(nativeField(api, false));

    // A request's own strict wins over the adapter's.
    await consume(relaxed.model, { ...relaxed.request, output: { ...output, strict: true } });
    expect(relaxed.sent[2][key]).toEqual(nativeField(api, true));

    await consume(f.model, f.request);
    expect(f.sent[1]).not.toHaveProperty(key);
    expect(f.sent[1]).not.toHaveProperty("strictOutput");
    expect(f.sent[0]).not.toHaveProperty("strictOutput");
  });

  it(`${api} closes every object and drops $schema in strict mode, without changing the request`, async () => {
    const open = (properties: JsonObject): JsonObject => ({ type: "object", properties, required: Object.keys(properties) });
    const loose: JsonObject = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      ...open({
        nested: open({ b: { type: "string" } }),
        list: { type: "array", items: open({ c: { type: "string" } }) },
        either: { anyOf: [open({ d: { type: "string" } }), { type: "null" }] },
        ref: { $ref: "#/$defs/Item" },
        closed: { ...open({ e: { type: "string" } }), additionalProperties: false },
        tuple: { type: "array", prefixItems: [open({ g: { type: "string" } })] },
        map: { type: "object", additionalProperties: open({ h: { type: "string" } }) },
        negated: { not: open({ i: { type: "string" } }) },
        both: { allOf: [open({ j: { type: "string" } })] },
      }),
      $defs: { Item: open({ f: { type: "string" } }) },
    };
    const before = structuredClone(loose);
    const closed = (properties: JsonObject): JsonObject => ({ ...open(properties), additionalProperties: false });
    const { $schema: _dropped, ...rest } = loose;
    const expected = {
      ...rest,
      ...closed({
        nested: closed({ b: { type: "string" } }),
        list: { type: "array", items: closed({ c: { type: "string" } }) },
        either: { anyOf: [closed({ d: { type: "string" } }), { type: "null" }] },
        ref: { $ref: "#/$defs/Item" },
        closed: closed({ e: { type: "string" } }),
        tuple: { type: "array", prefixItems: [closed({ g: { type: "string" } })] },
        map: { type: "object", additionalProperties: closed({ h: { type: "string" } }) },
        // Subtrees under not and allOf are left as they are.
        negated: { not: open({ i: { type: "string" } }) },
        both: { allOf: [open({ j: { type: "string" } })] },
      }),
      $defs: { Item: closed({ f: { type: "string" } }) },
    };
    const f = fixture(api);
    await consume(f.model, { ...f.request, output: { name: "result", jsonSchema: loose } });
    const sent = api === "responses" ? f.sent[0].text.format.schema : f.sent[0].response_format.json_schema.schema;
    expect(sent).toEqual(expected);
    expect(loose).toEqual(before);

    // Without strict mode the schema is sent as is.
    const relaxed = fixture(api, { strictOutput: false });
    await consume(relaxed.model, { ...relaxed.request, output: { name: "result", jsonSchema: loose } });
    const asIs = api === "responses" ? relaxed.sent[0].text.format.schema : relaxed.sent[0].response_format.json_schema.schema;
    expect(asIs).toEqual(before);
  });

  it(`${api} sends a discriminated union's oneOf as anyOf in strict mode`, async () => {
    const shape = z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("circle"), radius: z.number() }),
      z.object({ kind: z.literal("square"), side: z.number() }),
    ]);
    const rendered = z.toJSONSchema(z.object({ shape }), { io: "input" }) as JsonObject;
    const branches = (rendered.properties as { shape: { oneOf: JsonObject[] } }).shape.oneOf;
    expect(branches).toHaveLength(2);
    const f = fixture(api);
    await consume(f.model, { ...f.request, output: { name: "result", jsonSchema: rendered } });
    const sent = api === "responses" ? f.sent[0].text.format.schema : f.sent[0].response_format.json_schema.schema;
    expect(sent.properties.shape).toEqual({
      anyOf: branches.map((branch) => ({ ...branch, additionalProperties: false })),
    });
  });

  it(`${api} rejects an optional field in strict mode before anything runs`, async () => {
    const optional: JsonObject = {
      type: "object",
      properties: { a: { type: "string" }, b: { type: "object", properties: { c: { type: "string" } }, required: [] } },
      required: ["a", "b"],
    };
    const f = fixture(api);
    expect(() => f.model.validate({ ...f.request, output: { name: "result", jsonSchema: optional } })).toThrow(
      expect.objectContaining({ code: "UnsupportedOption", message: expect.stringContaining(".nullable()") }),
    );
    expect(() => f.model.validate({ ...f.request, output: { name: "result", jsonSchema: optional, strict: false } })).not.toThrow();

    const outputSchema = z.object({ a: z.string().optional() });
    const agent = new Agent({ id: randomUUID(), model: f.model });
    await expect(agent.generate("hi", { outputSchema })).rejects.toMatchObject({ code: "UnsupportedOption" });
    expect(f.sent).toEqual([]);

    // A Session followUp rejects the same way before anything is queued.
    const controller = new Controller({ id: randomUUID(), agent: new Agent({ id: randomUUID(), model: f.model }) });
    await controller.initialize();
    try {
      const session = await controller.createSession();
      await session.thread.create();
      await expect(session.followUp("hi", { outputSchema })).rejects.toMatchObject({ code: "UnsupportedOption" });
      expect(session.queue.count()).toBe(0);
      expect(f.sent).toEqual([]);
    } finally { await controller.dispose(); }

    const relaxed = fixture(api, { strictOutput: false }, () => answer(api, '{"a":"x"}'));
    const lenient = new Agent({ id: randomUUID(), model: relaxed.model });
    expect(await lenient.generate("hi", { outputSchema })).toMatchObject({ status: "completed", output: { a: "x" } });
  });

  it(`${api} rejects a strictOutput that is not a boolean`, () => {
    expect(() => fixture(api, { strictOutput: "yes" })).toThrow(
      expect.objectContaining({ code: "InvalidConfiguration" }),
    );
  });

  it(`${api} rejects developer ${key} when output is set`, async () => {
    const native: JsonObject = api === "responses"
      ? { text: { format: { type: "text" } } }
      : { response_format: { type: "json_object" } };
    const f = fixture(api);
    expect(() => f.model.validate({ ...f.request, options: native, output })).toThrow(
      expect.objectContaining({ code: "UnsupportedOption" }),
    );
    if (api === "responses") {
      // A developer text without format merges with the output format.
      const merged = fixture(api);
      await consume(merged.model, { ...merged.request, options: { text: { verbosity: "low" } }, output });
      expect(merged.sent[0].text).toEqual({ verbosity: "low", ...nativeField(api, true) });
    } else {
      // Chat response_format is fully reserved.
      expect(() => f.model.validate({ ...f.request, options: { response_format: { type: "text" } }, output })).toThrow(
        expect.objectContaining({ code: "UnsupportedOption" }),
      );
    }
    // Without output the option passes through unchanged.
    await consume(f.model, { ...f.request, options: native });
    expect(f.sent[0][key]).toEqual(native[key]);

    // A constructor option reaches the request the same way: the Agent rejects before anything runs.
    const configured = fixture(api, native);
    const agent = new Agent({ id: randomUUID(), model: configured.model });
    await expect(agent.generate("hi", { outputSchema: z.object({ answer: z.string() }) })).rejects.toMatchObject({ code: "UnsupportedOption" });
    expect(configured.sent).toEqual([]);
  });

  it(`${api} rejects a request hook that removes or changes ${key}`, async () => {
    for (const change of [
      (body: JsonObject) => { const { [key]: _removed, ...rest } = body; return rest; },
      (body: JsonObject) => ({ ...body, [key]: { type: "json_object" } }),
    ]) {
      const f = fixture(api);
      await expect(
        consume(f.model, { ...f.request, output }, {
          signal: new AbortController().signal,
          prepareRequest: async (_protocol, body) => change(body),
        }),
      ).rejects.toMatchObject({ code: "UnsupportedOption" });
      expect(f.sent).toEqual([]);
    }
    // Without output a hook may still add the field.
    const f = fixture(api);
    await consume(f.model, f.request, {
      signal: new AbortController().signal,
      prepareRequest: async (_protocol, body) => ({ ...body, [key]: { type: "json_object" } }),
    });
    expect(f.sent[0][key]).toEqual({ type: "json_object" });

    // Without output a hook may rewrite a developer field.
    const developer: JsonObject = api === "responses"
      ? { text: { verbosity: "low" } }
      : { response_format: { type: "text" } };
    const rewritten: JsonObject = api === "responses"
      ? { text: { verbosity: "high" } }
      : { response_format: { type: "json_object" } };
    const rewrite = fixture(api);
    await consume(rewrite.model, { ...rewrite.request, options: developer }, {
      signal: new AbortController().signal,
      prepareRequest: async (_protocol, body) => ({ ...body, ...rewritten }),
    });
    expect(rewrite.sent[0][key]).toEqual(rewritten[key]);

    // A hook that leaves the body as it is (a JSON round trip) still sends with output.
    const same = fixture(api);
    await consume(same.model, { ...same.request, output }, {
      signal: new AbortController().signal,
      prepareRequest: async (_protocol, body) => JSON.parse(JSON.stringify(body)),
    });
    expect(same.sent[0][key]).toEqual(nativeField(api, true));
  });

  it(`${api} parses a streamed JSON answer into the call's output`, async () => {
    const f = fixture(api);
    const agent = new Agent({ id: randomUUID(), model: f.model });
    expect(await agent.generate("hi", { outputSchema: z.object({ answer: z.string() }) })).toMatchObject({ status: "completed", output: { answer: "ok" } });
    expect(f.sent[0][key]).toEqual(
      api === "responses"
        ? { format: expect.objectContaining({ type: "json_schema", name: "output", strict: true }) }
        : { type: "json_schema", json_schema: expect.objectContaining({ name: "output", strict: true }) },
    );
  });

  it(`${api} fails a refusal with ProviderRefusal only when output is set`, async () => {
    const refusal = () => api === "responses"
      ? responsesCompleted({ type: "refusal", refusal: REFUSAL })
      : chatChunks({ refusal: REFUSAL }, "stop");
    const typed = fixture(api, {}, refusal);
    const agent = new Agent({ id: randomUUID(), model: typed.model });
    expect(await agent.generate("hi", { outputSchema: z.object({ answer: z.string() }) })).toMatchObject({
      status: "failed",
      output: null,
      error: { code: "ProviderRefusal", source: "provider", message: expect.stringContaining(REFUSAL) },
    });

    const plain = fixture(api, {}, refusal);
    const text = new Agent({ id: randomUUID(), model: plain.model });
    const outcome = await text.generate("hi");
    expect(outcome.status).toBe("completed");
    expect(outcome.messages[0]!.content[0]).toMatchObject({ text: REFUSAL });
  });

  const limits = api === "responses"
    ? ["max_output_tokens", "content_filter"]
    : ["length", "content_filter"];
  it.each(limits)(`${api} fails an incomplete answer (%s) with ProviderIncomplete when output is set`, async (reason) => {
    const reply = () => api === "responses"
      ? responsesEvents([
          {
            type: "response.incomplete",
            response: {
              id: "r1",
              status: "incomplete",
              output: responsesMessage({ type: "output_text", text: '{"ans', annotations: [] }),
              usage: null,
              incomplete_details: { reason },
            },
          } as { type: string },
        ])
      : chatChunks({ content: '{"ans' }, reason);
    const typed = fixture(api, {}, reply);
    const agent = new Agent({ id: randomUUID(), model: typed.model });
    expect(await agent.generate("hi", { outputSchema: z.object({ answer: z.string() }) })).toMatchObject({
      status: "failed",
      output: null,
      error: { code: "ProviderIncomplete", source: "provider", message: expect.stringContaining(reason) },
    });
  });
}

it("chat-completions keeps a plain text answer that hits the length limit", async () => {
  const f = fixture("chat-completions", {}, () => chatChunks({ content: "partial" }, "length"));
  const agent = new Agent({ id: randomUUID(), model: f.model });
  const outcome = await agent.generate("hi");
  expect(outcome.status).toBe("completed");
  expect(outcome.messages[0]!.content[0]).toMatchObject({ text: "partial" });
});

for (const api of ["responses", "chat-completions"] as const) {
  it(`${api} sends an array call schema wrapped as { value }, valid under strict mode`, async () => {
    const f = fixture(api, {}, () => answer(api, '{"value":[{"n":1}]}'));
    const agent = new Agent({ id: randomUUID(), model: f.model });
    const outcome = await agent.generate("hi", { outputSchema: z.array(z.object({ n: z.number() })) });
    expect(outcome).toMatchObject({ status: "completed", output: [{ n: 1 }] });
    const sent = api === "responses" ? f.sent[0].text.format : f.sent[0].response_format.json_schema;
    expect(sent).toMatchObject({ strict: true, schema: { type: "object", required: ["value"], additionalProperties: false } });
    expect(sent.schema.properties.value.type).toBe("array");
  });
}
