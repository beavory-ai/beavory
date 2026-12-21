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
// 2000 aliases fit the size limit and exhaust the stack of a recursive walk.
const chain = (length: number) => ({
  type: "object", properties: { a: { $ref: "#/$defs/A0" } },
  $defs: Object.fromEntries(Array.from({ length }, (_, i) => ["A" + i, i === length - 1 ? { type: "string" } : { $ref: "#/$defs/A" + (i + 1) }])),
});
const nestedOutput = (levels: number): string => levels === 0 ? '"x"' : `{"a":${nestedOutput(levels - 1)}}`;

test.each([
  ["a remote $ref", { type: "object", properties: { a: { $ref: "https://schemas.invalid/a.json" } } }],
  ["a root $ref", { type: "object", properties: { a: { $ref: "#" } } }],
  ["a $ref cycle", { type: "object", properties: { a: { $ref: "#/$defs/A" } }, $defs: { A: { type: "object", properties: { next: { $ref: "#/$defs/A" } } } } }],
  ["a two-step $ref cycle", { type: "object", properties: { a: { $ref: "#/$defs/A" } }, $defs: { A: { $ref: "#/$defs/B" }, B: { $ref: "#/$defs/A" } } }],
  ["a $ref chain that exhausts the stack", chain(2000)],
  ["a missing $ref target", { type: "object", properties: { a: { $ref: "#/$defs/missing" } } }],
  ["nesting deeper than the limit", nested(16)],
  ["a schema over the size limit", { type: "object", description: "x".repeat(65537) }],
  ["a keyword Zod cannot convert", { type: "object", if: { required: ["a"] }, then: { required: ["b"] } }],
  ["an unknown type", { type: "object", properties: { a: { type: "decimal" } } }],
  ["an array root", [schema]],
  ["a boolean root", true],
  ["a null root", null],
  ["a string root", "object"],
])("%s is rejected before any model call", async (_, outputJsonSchema) => {
  const { model, path } = await agentHost([{ text: '{"n":3}' }]);
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  for (const route of ["/generate", "/stream"]) {
    const response = await post(path + route, { input: "count", options: { outputJsonSchema } });
    expect(response.status).toBe(400);
    const { error } = await response.json();
    expect(error.code).toBe("InvalidRequest");
    expect(error.message).toContain("options.outputJsonSchema");
  }
  expect(model.calls).toHaveLength(0);
  expect(fetchSpy.mock.calls.every(([url]) => String(url).startsWith(host!.url))).toBe(true);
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
