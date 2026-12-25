import { afterEach, expect, test, vi } from "vitest";
import { Agent } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { z } from "zod";
import { start } from "./helpers.js";
import { MAX_OUTPUT_SCHEMA_BYTES, checkConverted, outputSchemaFromJson } from "../src/http/output-schema.js";

let host: Awaited<ReturnType<typeof start>> | undefined;
afterEach(async () => { vi.restoreAllMocks(); await host?.server.shutdown(); host = undefined; });

const schema = { type: "object", properties: { n: { type: "number" } }, required: ["n"], additionalProperties: false };
function frames(text: string) { return text.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6))); }
async function agentHost(script: ConstructorParameters<typeof MockModel>[0]) {
  const model = new MockModel(script);
  const agent = new Agent({ id: crypto.randomUUID(), model });
  host = await start({ agents: [agent] });
  return { model, path: `/api/agents/${agent.id}` };
}
async function post(path: string, body: unknown) {
  return fetch(host!.url + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

test("generate parses the output a JSON Schema describes", async () => {
  const { model, path } = await agentHost([{ text: '{"n":3}' }]);
  const response = await post(path + "/generate", { input: "count", options: { outputJsonSchema: schema } });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ status: "completed", output: { n: 3 } });
  expect(model.calls[0]!.output).toMatchObject({ name: "output", jsonSchema: { type: "object", required: ["n"] } });
});

test("stream ends with the parsed output in the last state", async () => {
  const { path } = await agentHost([{ text: ['{"n":', "3}"] }]);
  const response = await post(path + "/stream", { input: "count", options: { outputJsonSchema: schema } });
  expect(response.status).toBe(200);
  expect(frames(await response.text()).at(-1)!.payload.state).toMatchObject({ status: "completed", output: { n: 3 } });
});

// JSON nesting of nested(k) is 2k + 2: each level adds the schema and its `properties`; the leaf adds itself and `enum`.
const nested = (levels: number): Record<string, unknown> =>
  levels === 0 ? { type: "string", enum: ["x"] } : { type: "object", properties: { a: nested(levels - 1) }, required: ["a"] };
const chain = (length: number) => ({
  type: "object", properties: { a: { $ref: "#/$defs/A0" } },
  $defs: Object.fromEntries(Array.from({ length }, (_, i) => ["A" + i, i === length - 1 ? { type: "string" } : { $ref: "#/$defs/A" + (i + 1) }])),
});
// Each definition refers to the next one `width` times: a few KB of JSON that expands to width^length copies.
const fanOut = (length: number, width: number) => ({
  type: "object", properties: { r: { $ref: "#/$defs/A0" } }, required: ["r"], additionalProperties: false,
  $defs: Object.fromEntries(Array.from({ length }, (_, i) => ["A" + i, i === length - 1 ? { type: "string" } : {
    type: "object", properties: Object.fromEntries(Array.from({ length: width }, (_, p) => ["p" + p, { $ref: "#/$defs/A" + (i + 1) }])),
  }])),
});
const nestedOutput = (levels: number): string => levels === 0 ? '"x"' : `{"a":${nestedOutput(levels - 1)}}`;
const string = (extra: object) => ({ type: "string", ...extra });
// Three copies of `type` made Zod convert each level three times: 670 bytes at 10 levels took seconds and a gigabyte.
const typeArray = (levels: number): Record<string, unknown> =>
  levels === 0 ? { type: "string" } : { type: ["object", "object", "object"], properties: { a: typeArray(levels - 1) } };
const propertiesArrayDag = (length: number) => ({
  type: "object", properties: [{ $ref: "#/$defs/A0" }],
  $defs: Object.fromEntries(Array.from({ length }, (_, i) => ["A" + i, i === length - 1 ? { type: "string" } : { type: "object", properties: [{ $ref: "#/$defs/A" + (i + 1) }, { $ref: "#/$defs/A" + (i + 1) }] }])),
});
const doubling = (levels: number) => ({
  type: "object", properties: { r: { $ref: "#/$defs/L" + levels } },
  $defs: Object.fromEntries(Array.from({ length: levels + 1 }, (_, i) => ["L" + i, i === 0 ? { type: "string" } : {
    type: "array", items: { $ref: "#/$defs/L" + (i - 1) }, anyOf: [{ type: "array", items: { $ref: "#/$defs/L" + (i - 1) } }, { type: "null" }],
  }])),
});
// Guards super-linear blow-ups in schema checks, which took seconds to minutes; generous so a slow CI machine does not flake.
const SLOW_MS = 5000;
/** Runs `run` and counts the default messages Zod builds from its locale: one per issue that has no message of its own. */
async function countLocaleMessages<T>(run: () => Promise<T>): Promise<[T, number]> {
  const localeError = vi.spyOn(z.config(), "localeError");
  try { return [await run(), localeError.mock.calls.length]; }
  finally { localeError.mockRestore(); }
}
const DEPTH = "nests deeper than 32 levels", SIZE = "exceeds 65536 bytes", REF = "$ref must point to a schema in the root $defs";
const ROOT = "must be a JSON Schema object";
const unsupported = (keyword: string, where: string) => `may not use "${keyword}" ${where}`;
const invalid = (keyword: string, where: string) => `has an invalid "${keyword}" ${where}`;
const mismatch = (value: string, where: string) => `has a "type" that does not match the value ${value} ${where}`;

test.each([
  ["a remote $ref", { type: "object", properties: { a: { $ref: "https://schemas.invalid/a.json" } } }, REF],
  ["a root $ref", { type: "object", properties: { a: { $ref: "#" } } }, REF],
  ["a missing $ref target", { type: "object", properties: { a: { $ref: "#/$defs/missing" } } }, REF],
  ["a $ref cycle", { type: "object", properties: { a: { $ref: "#/$defs/A" } }, $defs: { A: { type: "object", properties: { next: { $ref: "#/$defs/A" } } } } }, "has a $ref cycle"],
  ["a two-step $ref cycle", { type: "object", properties: { a: { $ref: "#/$defs/A" } }, $defs: { A: { $ref: "#/$defs/B" }, B: { $ref: "#/$defs/A" } } }, "has a $ref cycle"],
  ["a 300-step $ref chain", chain(300), DEPTH],
  ["nesting deeper than the limit", nested(16), DEPTH],
  ["a schema over the size limit", { type: "object", description: "x".repeat(65537) }, SIZE],
  ["a 24-level $ref fan-out", fanOut(24, 2), DEPTH],
  ["an 8-level, 6-wide $ref fan-out", fanOut(8, 6), SIZE],
  ["a $ref fan-out through a properties array", propertiesArrayDag(24), invalid("properties", "at the root")],
  ["a $ref cycle through a properties array", { type: "object", properties: [{ $ref: "#/$defs/A" }], $defs: { A: { type: "object", properties: [{ $ref: "#/$defs/A" }] } } }, invalid("properties", "at the root")],
  ["a pattern in a properties array", { type: "object", properties: [string({ pattern: "^(a+)+$" })], required: ["0"] }, invalid("properties", "at the root")],
  ["nested type arrays", { type: "object", properties: { r: typeArray(10) } }, invalid("type", "at /properties/r")],
  ["a pattern on a property", { type: "object", properties: { a: string({ pattern: "^(a+)+$" }) } }, unsupported("pattern", "at /properties/a")],
  ["a pattern in $defs", { type: "object", properties: { a: { $ref: "#/$defs/A" } }, $defs: { A: string({ pattern: "^(a+)+$" }) } }, unsupported("pattern", "at /$defs/A")],
  ["a pattern under anyOf items", { type: "object", properties: { a: { type: "array", items: { anyOf: [string({ pattern: "^a$" }), { type: "null" }] } } } }, unsupported("pattern", "at /properties/a/items/anyOf/0")],
  ["patternProperties", { type: "object", patternProperties: { "^(a+)+$": { type: "string" } } }, unsupported("patternProperties", "at the root")],
  ["propertyNames", { type: "object", propertyNames: { pattern: "^(a+)+$" } }, unsupported("propertyNames", "at the root")],
  ["a keyword outside the subset", { type: "object", if: { required: ["a"] }, then: { required: ["b"] } }, unsupported("if", "at the root")],
  ["oneOf", { type: "object", properties: { a: { oneOf: [{ type: "string" }] } } }, unsupported("oneOf", "at /properties/a")],
  ["a default", { type: "object", properties: { a: string({ default: "x" }) } }, unsupported("default", "at /properties/a")],
  ["$defs below the root", { type: "object", properties: { a: { $defs: {}, type: "string" } } }, unsupported("$defs", "at /properties/a")],
  ["an unknown type", { type: "object", properties: { a: { type: "decimal" } } }, invalid("type", "at /properties/a")],
  ["a type array without null", { type: "object", properties: { a: { type: ["string", "number"] } } }, invalid("type", "at /properties/a")],
  ["items as an array", { type: "object", properties: { a: { type: "array", items: [{ type: "string" }] } } }, "needs a schema object at /properties/a/items"],
  ["an empty anyOf", { type: "object", properties: { a: { anyOf: [] } } }, invalid("anyOf", "at /properties/a")],
  ["a three-branch anyOf", { type: "object", properties: { a: { anyOf: [{ type: "string" }, { type: "number" }, { type: "null" }] } } }, invalid("anyOf", "at /properties/a")],
  ["an anyOf without a null branch", { type: "object", properties: { a: { anyOf: [{ type: "string" }, { type: "number" }] } } }, invalid("anyOf", "at /properties/a")],
  // Every failed branch keeps one issue per array element: 1400 branches over a long answer exhausted the heap.
  ["an anyOf of many array branches", {
    type: "object", properties: {
      r: {
        anyOf: [
          ...Array.from({ length: 1399 }, () => ({ type: "array", items: { const: "x" } })), { type: "array", items: { type: "integer" } },
        ]
      }
    }
  }, invalid("anyOf", "at /properties/r")],
  // An anyOf beside `type` converts to an intersection that runs both sides over the whole answer.
  ["an anyOf beside type", { type: "object", anyOf: [{ type: "object" }, { type: "null" }] }, unsupported("type", 'beside "anyOf" at the root')],
  ["doubling intersections through $defs", doubling(7), unsupported("type", 'beside "anyOf" at /$defs/L1')],
  ["an anyOf beside enum", { type: "object", properties: { a: { enum: ["a"], anyOf: [{ type: "string" }, { type: "null" }] } } }, unsupported("enum", 'beside "anyOf" at /properties/a')],
  // A value set is compiled from its values alone: a const or type beside it would be dropped without a word.
  ["a const beside enum", { type: "object", properties: { a: { const: "a", enum: ["a", "b"] } } }, unsupported("const", 'beside "enum" at /properties/a')],
  ["an integer type beside a fractional enum value", { type: "object", properties: { a: { type: "integer", enum: [1, 2.5] } } }, mismatch("2.5", "at /properties/a")],
  ["a string type beside number enum values", { type: "object", properties: { a: { type: "string", enum: [1, 2] } } }, mismatch("1", "at /properties/a")],
  ["a nullable type beside a value it does not allow", { type: "object", properties: { a: { type: ["string", "null"], enum: ["a", true] } } }, mismatch("true", "at /properties/a")],
  ["a const branch whose type does not match", { type: "object", properties: { a: { anyOf: [{ type: "string", const: 1 }, { const: 2 }] } } }, mismatch("1", "at /properties/a/anyOf/0")],
  ["an enum of objects", { type: "object", properties: { a: { enum: [{}] } } }, invalid("enum", "at /properties/a")],
  ["an empty enum", { type: "object", properties: { a: { enum: [] } } }, invalid("enum", "at /properties/a")],
  ["an enum with an array value", { type: "object", properties: { a: { enum: [1, [1]] } } }, invalid("enum", "at /properties/a")],
  ["an anyOf mixing const and schema branches", { type: "object", properties: { a: { anyOf: [{ const: 1 }, { type: "string" }] } } }, invalid("anyOf", "at /properties/a")],
  ["a const branch with another keyword", { type: "object", properties: { a: { anyOf: [{ const: 1, minimum: 0 }, { const: 2 }] } } }, invalid("anyOf", "at /properties/a")],
  ["a const branch holding an object", { type: "object", properties: { a: { anyOf: [{ const: {} }, { const: 2 }] } } }, invalid("const", "at /properties/a/anyOf/0")],
  ["an anyOf of consts over the value limit", { type: "object", properties: { a: { anyOf: Array.from({ length: 1001 }, (_, i) => ({ const: i })) } } }, invalid("anyOf", "at /properties/a")],
  ["an enum over the value limit", { type: "object", properties: { a: { enum: Array.from({ length: 1001 }, (_, i) => "v" + i) } } }, invalid("enum", "at /properties/a")],
  ["a definitions keyword", { type: "object", definitions: { A: { type: "string" } } }, unsupported("definitions", "at the root")],
  ["a $ref into definitions", { type: "object", properties: { a: { $ref: "#/definitions/A" } } }, REF],
  ["a draft-07 $schema", { $schema: "http://json-schema.org/draft-07/schema#", type: "object" }, invalid("$schema", "at the root")],
  // Zod's object parse ignores an own "__proto__" key, so the provider would be told it is required while the output drops it.
  ["a __proto__ property", JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}},"required":["__proto__"]}'), 'may not use the name "__proto__" at /properties'],
  ["a __proto__ definition", JSON.parse('{"type":"object","properties":{"a":{"$ref":"#/$defs/__proto__"}},"$defs":{"__proto__":{"type":"string"}}}'), 'may not use the name "__proto__" at /$defs'],
  ["a required __proto__", { type: "object", properties: { a: { type: "string" } }, required: ["a", "__proto__"] }, invalid("required", "at the root")],
  ["an array root", [schema], ROOT],
  ["a boolean root", true, ROOT],
  ["a null root", null, ROOT],
  ["a string root", "object", ROOT],
])("%s is rejected before any model call", async (_, outputJsonSchema, reason) => {
  const { model, path } = await agentHost([{ text: '{"n":3}' }]);
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  for (const route of ["/generate", "/stream"]) {
    const started = performance.now();
    const response = await post(path + route, { input: "count", options: { outputJsonSchema } });
    expect(performance.now() - started).toBeLessThan(SLOW_MS);
    expect(response.status).toBe(400);
    const { error } = await response.json();
    expect(error.code).toBe("InvalidRequest");
    expect(error.message).toContain("options.outputJsonSchema " + reason);
  }
  expect(model.calls).toHaveLength(0);
  expect(fetchSpy.mock.calls.every(([url]) => String(url).startsWith(host!.url))).toBe(true);
});

test("a schema of exactly the size limit is accepted, and one byte more is not", async () => {
  // Without $refs the measured size is the schema's JSON byte length.
  const sized = (bytes: number) => {
    const empty = { type: "object", description: "" };
    return { ...empty, description: "x".repeat(bytes - Buffer.byteLength(JSON.stringify(empty))) };
  };
  const atLimit = sized(MAX_OUTPUT_SCHEMA_BYTES);
  expect(Buffer.byteLength(JSON.stringify(atLimit))).toBe(MAX_OUTPUT_SCHEMA_BYTES);
  const { model, path } = await agentHost([{ text: "{}" }]);
  const accepted = await post(path + "/generate", { input: "go", options: { outputJsonSchema: atLimit } });
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toMatchObject({ status: "completed", output: {} });
  const refused = await post(path + "/generate", { input: "go", options: { outputJsonSchema: sized(MAX_OUTPUT_SCHEMA_BYTES + 1) } });
  expect(refused.status).toBe(400);
  expect((await refused.json()).error.message).toContain("options.outputJsonSchema " + SIZE);
  expect(model.calls).toHaveLength(1);
});

test("the size limit holds for a schema measured with its $refs expanded: exactly the limit is accepted, one byte more is not", async () => {
  const shared = { type: "string", description: "y".repeat(20000) };
  // The measured size: the schema's JSON with each $ref replaced by its target.
  const expandedBytes = (value: object) => Buffer.byteLength(JSON.stringify(value, (key, child) => key === "$ref" ? shared : child));
  const sized = (bytes: number) => {
    const empty = {
      type: "object", description: "",
      properties: { a: { $ref: "#/$defs/shared" }, b: { $ref: "#/$defs/shared" } }, $defs: { shared },
    };
    return { ...empty, description: "x".repeat(bytes - expandedBytes(empty)) };
  };
  const atLimit = sized(MAX_OUTPUT_SCHEMA_BYTES), overLimit = sized(MAX_OUTPUT_SCHEMA_BYTES + 1);
  expect(expandedBytes(atLimit)).toBe(MAX_OUTPUT_SCHEMA_BYTES);
  expect(expandedBytes(overLimit)).toBe(MAX_OUTPUT_SCHEMA_BYTES + 1);
  // Unexpanded, both are well under the limit: only the $ref-expanded measure separates them.
  expect(Buffer.byteLength(JSON.stringify(overLimit))).toBeLessThan(MAX_OUTPUT_SCHEMA_BYTES - shared.description.length);
  const { model, path } = await agentHost([{ text: "{}" }]);
  const accepted = await post(path + "/generate", { input: "go", options: { outputJsonSchema: atLimit } });
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toMatchObject({ status: "completed", output: {} });
  const refused = await post(path + "/generate", { input: "go", options: { outputJsonSchema: overLimit } });
  expect(refused.status).toBe(400);
  expect((await refused.json()).error.message).toContain(`options.outputJsonSchema exceeds ${MAX_OUTPUT_SCHEMA_BYTES} bytes with its $refs expanded`);
  expect(model.calls).toHaveLength(1);
});

test("the converted Zod schema may only use linear node types", () => {
  for (const schema of [
    z.intersection(z.string(), z.string()), z.union([z.string(), z.number(), z.null()]), z.union([z.string(), z.number()]),
    z.tuple([z.string()]), z.object({ a: z.array(z.tuple([])) }), z.record(z.string(), z.string()), z.lazy(() => z.string()),
    z.string().transform(value => value.length), z.object({}).catchall(z.intersection(z.string(), z.string())),
  ]) expect(() => checkConverted(schema), schema._zod.def.type).toThrow("converts to an unsupported Zod");
  const shared = z.object({ a: z.string() });
  for (const schema of [
    z.object({ a: z.string().optional(), b: z.number().int().nullable(), c: z.union([z.null(), z.boolean()]), d: shared, e: shared }).strict(),
    z.array(z.enum(["a", "b"])), z.literal(3), z.literal([1, "a", null]), z.object({}).catchall(z.number()), z.any(),
  ]) expect(() => checkConverted(schema)).not.toThrow();
});

test("a rejected name is echoed only in part", async () => {
  const { model, path } = await agentHost([]);
  const long = "k".repeat(10_000);
  for (const outputJsonSchema of [
    { type: "object", [long]: true },
    { type: "object", properties: { [long]: { type: "string", pattern: "x" } } },
    { type: "object", properties: { a: { $ref: "#/$defs/" + long } } },
  ]) {
    const { error } = await (await post(path + "/generate", { input: "go", options: { outputJsonSchema } })).json();
    expect(error.code).toBe("InvalidRequest");
    expect(error.message).toMatch(/k{50,64}…/);
    expect(error.message.length).toBeLessThan(300);
  }
  expect(model.calls).toHaveLength(0);
});

test("a failing answer against a long enum ends failed with a short repair message", async () => {
  const outputJsonSchema = {
    type: "object", properties: { r: { type: "array", items: { type: "string", enum: ["q".repeat(30000), "w".repeat(30000)] } } },
    required: ["r"], additionalProperties: false,
  };
  const answer = JSON.stringify({ r: Array(5000).fill(0) });
  const { model, path } = await agentHost([{ text: answer }, { text: answer }]);
  // Zod's default message for a failed value set lists every value, once per failing element; no issue may need one.
  const [result, built] = await countLocaleMessages(async () => (await post(path + "/generate", { input: "go", options: { outputJsonSchema } })).json());
  expect(built).toBe(0);
  expect(result).toMatchObject({ status: "failed", error: { code: "InvalidData" } });
  // The second model request carries the repair message, naming the allowed values cut short.
  const repair = JSON.stringify(model.calls[1]!.messages.at(-1));
  expect(repair).toContain("…and 4980 more");
  expect(repair).toContain(`r.0: expected one of ${JSON.stringify(JSON.stringify("q".repeat(32) + "…")).slice(1, -1)}`);
  expect(repair.length).toBeLessThan(5000);
});

test("a nullable root from z.toJSONSchema() runs", async () => {
  const person = z.object({ name: z.string() });
  const { path } = await agentHost([{ text: '{"value":{"name":"Ann"}}' }, { text: '{"value":{"a":{"name":"A"},"b":{"name":"B"}}}' }]);
  for (const [zodSchema, output] of [
    [person.nullable(), { name: "Ann" }],
    [z.object({ a: person, b: person }).nullable(), { a: { name: "A" }, b: { name: "B" } }],
  ] as const) {
    const outputJsonSchema = z.toJSONSchema(zodSchema, { reused: "ref" });
    expect(outputJsonSchema).toHaveProperty("anyOf");
    const response = await post(path + "/generate", { input: "go", options: { outputJsonSchema } });
    expect(await response.json()).toMatchObject({ status: "completed", output });
  }
});

test("a nullable anyOf and a string enum run", async () => {
  const { path } = await agentHost([{ text: '{"a":null,"b":["x",null],"c":"two"}' }]);
  const outputJsonSchema = {
    type: "object", required: ["a", "b", "c"], additionalProperties: false, properties: {
      a: { anyOf: [{ type: "object", properties: { n: { type: "number" } }, required: ["n"], additionalProperties: false }, { type: "null", description: "none" }] },
      b: { type: "array", items: { anyOf: [{ type: "null" }, { type: "string" }] } },
      c: { type: "string", enum: Array.from({ length: 1000 }, (_, i) => i === 1 ? "two" : "v" + i) },
    },
  };
  const response = await post(path + "/generate", { input: "go", options: { outputJsonSchema } });
  expect(await response.json()).toMatchObject({ status: "completed", output: { a: null, b: ["x", null], c: "two" } });
});

test("keyword names are plain property names inside properties", async () => {
  const { path } = await agentHost([{ text: '{"pattern":"x","$ref":"y"}' }]);
  const outputJsonSchema = {
    type: "object", properties: { pattern: { type: "string" }, $ref: { type: "string" } }, required: ["pattern", "$ref"], additionalProperties: false,
  };
  const response = await post(path + "/generate", { input: "go", options: { outputJsonSchema } });
  expect(await response.json()).toMatchObject({ status: "completed", output: { pattern: "x", $ref: "y" } });
});

test("a provider-style strict schema runs", async () => {
  const output = {
    title: "Checkout fails", severity: "high", steps: [{ action: "open cart", expected: "cart opens" }],
    assignee: null, owner: { name: "Ann", team: { $ref: null } }, estimate: 2.5,
  };
  const { model, path } = await agentHost([{ text: JSON.stringify(output) }]);
  const outputJsonSchema = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "Triage", description: "A triaged bug report.", type: "object",
    properties: {
      title: { type: "string", minLength: 1, maxLength: 200 },
      severity: { type: "string", enum: ["low", "medium", "high"] },
      steps: {
        type: "array", minItems: 1, maxItems: 20, items: {
          type: "object", properties: { action: { type: "string" }, expected: { type: "string" } }, required: ["action", "expected"], additionalProperties: false,
        }
      },
      assignee: { anyOf: [{ type: "string", format: "email" }, { type: "null" }] },
      owner: { $ref: "#/$defs/Person" },
      estimate: { type: ["number", "null"], minimum: 0, exclusiveMaximum: 100, multipleOf: 0.5 },
    },
    required: ["title", "severity", "steps", "assignee", "owner", "estimate"], additionalProperties: false,
    $defs: {
      Person: { type: "object", properties: { name: { type: "string" }, team: { $ref: "#/$defs/Team" } }, required: ["name", "team"], additionalProperties: false },
      Team: { type: "object", properties: { $ref: { const: null } }, required: ["$ref"], additionalProperties: false },
    },
  };
  const response = await post(path + "/generate", { input: "triage", options: { outputJsonSchema } });
  expect(await response.json()).toMatchObject({ status: "completed", output });
  expect(model.calls[0]!.output!.jsonSchema).toMatchObject({ type: "object", required: ["title", "severity", "steps", "assignee", "owner", "estimate"] });
});

test("nesting at the limit is accepted", async () => {
  const { path } = await agentHost([{ text: nestedOutput(15) }]);
  const response = await post(path + "/generate", { input: "go", options: { outputJsonSchema: nested(15) } });
  expect(await response.json()).toMatchObject({ status: "completed", output: JSON.parse(nestedOutput(15)) });
});

test("an acyclic local $ref is accepted", async () => {
  const { path } = await agentHost([{ text: '{"a":{"b":"x"},"c":{"b":"y"}}' }]);
  const outputJsonSchema = {
    type: "object", properties: { a: { $ref: "#/$defs/B" }, c: { $ref: "#/$defs/B" } }, required: ["a", "c"], additionalProperties: false,
    $defs: { B: { type: "object", properties: { b: { type: "string" } }, required: ["b"], additionalProperties: false } },
  };
  const response = await post(path + "/generate", { input: "go", options: { outputJsonSchema } });
  expect(await response.json()).toMatchObject({ status: "completed", output: { a: { b: "x" }, c: { b: "y" } } });
});

test("a type every value of its value set matches is accepted, as z.toJSONSchema() writes it", () => {
  for (const schema of [
    z.toJSONSchema(z.object({ a: z.enum(["x", "y"]), b: z.literal(3), c: z.union([z.literal(1), z.literal(2)]), d: z.enum(["x"]).nullable() })),
    { type: "object", properties: { a: { type: "integer", enum: [1, 2] }, b: { type: "number", enum: [1, 2.5] }, c: { type: ["string", "null"], enum: ["a", null] } } },
  ]) expect(() => outputSchemaFromJson(schema)).not.toThrow();
});

// 1000 values of every scalar kind, as an enum and as an anyOf of consts.
const mixedValues = [true, false, null, ...Array.from({ length: 997 }, (_, i) => i % 2 ? i : "v" + i)];
const valueSets = [["an enum", { enum: mixedValues }], ["an anyOf of consts", { anyOf: mixedValues.map(value => ({ const: value })) }]] as const;
const FAILING_ELEMENTS = 100_000;

test.each(valueSets)("%s compiles to one membership check, so each failing element costs one issue", (_, valueSet) => {
  const converted = outputSchemaFromJson({ type: "object", properties: { r: { type: "array", items: valueSet } }, required: ["r"], additionalProperties: false });
  const element = (converted as z.ZodObject<{ r: z.ZodArray<z.ZodType> }>).shape.r.element;
  expect(element._zod.def.type).toBe("literal");
  expect(element.safeParse(1).success && element.safeParse("v0").success && element.safeParse(null).success).toBe(true);
  // No message is built, as core parses final output: Zod's default one for a failed value set lists every value.
  const parsed = converted.safeParse({ r: Array(FAILING_ELEMENTS).fill("none") }, { error: () => "" });
  expect(parsed.error!.issues).toHaveLength(FAILING_ELEMENTS);
  expect(parsed.error!.issues.every(issue => issue.code === "invalid_value")).toBe(true);
});

test.each(valueSets)("an answer failing %s on every element ends failed with a short repair message", async (_, valueSet) => {
  const outputJsonSchema = { type: "object", properties: { r: { type: "array", items: valueSet } }, required: ["r"], additionalProperties: false };
  const answer = JSON.stringify({ r: Array(FAILING_ELEMENTS).fill("none") });
  const { model, path } = await agentHost([{ text: answer }, { text: answer }]);
  // Zod's default message for a failed value set lists every value, once per failing element; no issue may need one.
  const [result, built] = await countLocaleMessages(async () => (await post(path + "/generate", { input: "go", options: { outputJsonSchema } })).json());
  expect(built).toBe(0);
  expect(result).toMatchObject({ status: "failed", error: { code: "InvalidData" } });
  const repair = JSON.stringify(model.calls[1]!.messages.at(-1));
  expect(repair).toContain(`…and ${FAILING_ELEMENTS - 20} more`);
  expect(repair.length).toBeLessThan(5000);
});

test("value sets of any JSON scalars run, nullable or described", async () => {
  const output = { a: 1, b: null, c: [2, null], d: "two" };
  const { model, path } = await agentHost([{ text: JSON.stringify(output) }]);
  const outputJsonSchema = {
    type: "object", required: ["a", "b", "c", "d"], additionalProperties: false, properties: {
      a: { enum: ["x", 1, true, null], description: "mixed" },
      b: { anyOf: [{ type: "number", const: 1 }, { type: "string", const: "two" }, { type: "null", const: null }] },
      c: { type: "array", items: { anyOf: [{ anyOf: [{ const: 1 }, { const: 2 }] }, { type: "null" }] } },
      d: { $ref: "#/$defs/D" },
    },
    $defs: { D: { anyOf: [{ const: "one", description: "first" }, { const: "two" }], description: "a name" } },
  };
  const response = await post(path + "/generate", { input: "go", options: { outputJsonSchema } });
  expect(await response.json()).toMatchObject({ status: "completed", output });
  // The provider is asked for the same value sets, descriptions kept.
  expect(model.calls[0]!.output!.jsonSchema).toMatchObject({
    properties: {
      a: { enum: ["x", 1, true, null], description: "mixed" }, b: { enum: [1, "two", null] }, d: { enum: ["one", "two"], description: "a name" },
    }
  });
});
