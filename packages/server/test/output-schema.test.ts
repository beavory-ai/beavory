import { afterEach, expect, test, vi } from "vitest";
import { Agent } from "@tessar/core";
import { ScriptedProvider } from "@tessar/core/testing";
import { start } from "./helpers.js";

let host: Awaited<ReturnType<typeof start>> | undefined;
afterEach(async () => { vi.restoreAllMocks(); await host?.server.shutdown(); host = undefined; });

const schema = { type: "object", properties: { n: { type: "number" } }, required: ["n"], additionalProperties: false };
function frames(text: string) { return text.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6))); }
async function agentHost(script: ConstructorParameters<typeof ScriptedProvider>[0]) {
  const model = new ScriptedProvider(script);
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
  const { path } = await agentHost([{ textDeltas: ['{"n":', "3}"] }]);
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
const DEPTH = "nests deeper than 32 levels", SIZE = "exceeds 65536 bytes", REF = "$ref must point to a schema in the root $defs";
const CONVERT = "cannot be converted", ROOT = "must be a JSON Schema object";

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
  ["a pattern on a property", { type: "object", properties: { a: string({ pattern: "^(a+)+$" }) } }, "may not use pattern"],
  ["a pattern in $defs", { type: "object", properties: { a: { $ref: "#/$defs/A" } }, $defs: { A: string({ pattern: "^(a+)+$" }) } }, "may not use pattern"],
  ["a pattern under anyOf items", { type: "object", properties: { a: { type: "array", items: { anyOf: [string({ pattern: "^a$" })] } } } }, "may not use pattern"],
  ["patternProperties", { type: "object", patternProperties: { "^(a+)+$": { type: "string" } } }, "may not use patternProperties"],
  ["a propertyNames pattern", { type: "object", propertyNames: { pattern: "^(a+)+$" } }, "may not use pattern"],
  ["a keyword Zod cannot convert", { type: "object", if: { required: ["a"] }, then: { required: ["b"] } }, CONVERT],
  ["an unknown type", { type: "object", properties: { a: { type: "decimal" } } }, CONVERT],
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
    expect(performance.now() - started).toBeLessThan(1000);
    expect(response.status).toBe(400);
    const { error } = await response.json();
    expect(error.code).toBe("InvalidRequest");
    expect(error.message).toContain("options.outputJsonSchema " + reason);
  }
  expect(model.calls).toHaveLength(0);
  expect(fetchSpy.mock.calls.every(([url]) => String(url).startsWith(host!.url))).toBe(true);
});

test("keyword names are only keywords in schema positions", async () => {
  const { path } = await agentHost([{ text: '{"pattern":"x"}' }]);
  const outputJsonSchema = {
    type: "object", properties: { pattern: { type: "string", default: "x", examples: [{ $ref: "https://schemas.invalid/a.json" }] } },
    required: ["pattern"], additionalProperties: false,
  };
  const response = await post(path + "/generate", { input: "go", options: { outputJsonSchema } });
  expect(await response.json()).toMatchObject({ status: "completed", output: { pattern: "x" } });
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
