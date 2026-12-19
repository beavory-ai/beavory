import { expect, it } from "vitest";
import { z } from "zod";
import {
  Agent,
  Controller,
  createMemoryBackend,
  createRecords,
  defineRecord,
  ready,
  AssistantMessage,
  MessageCodec,
  defineTool,
  type PluginContext,
} from "../../src/index.js";
import { ScriptedProvider } from "../../src/testing/scripted-provider.js";

const audit = defineRecord({
  namespace: "audit",
  schema: z.object({ action: z.string(), level: z.string().default("info") }),
});
const invalidRecord = (details: Record<string, unknown>) => ({
  code: "InvalidData",
  details: expect.objectContaining({ target: "record", ...details }),
});
const controllerWith = (options: Partial<ConstructorParameters<typeof Controller>[0]> = {}) =>
  new Controller({
    id: crypto.randomUUID(),
    agent: new Agent({ id: crypto.randomUUID(), model: new ScriptedProvider([]) }),
    ...options,
  });

it("defines an immutable record and validates its namespace", () => {
  expect(Object.isFrozen(audit)).toBe(true);
  expect(() => defineRecord({ namespace: "", schema: z.string() })).toThrow(
    expect.objectContaining({ code: "InvalidConfiguration" }),
  );
  for (const schema of [undefined, {}, { safeParse: () => ({ success: true }) }])
    expect(() => defineRecord({ namespace: "plain", schema: schema as never })).toThrow(
      expect.objectContaining({ code: "InvalidConfiguration" }),
    );
});

it("rejects invalid data on append without storing it", async () => {
  const backend = createMemoryBackend();
  const records = createRecords(backend.records);
  records.define(audit);
  await expect(
    records.append(audit, { id: "bad", data: { action: 1 } as never }),
  ).rejects.toMatchObject(invalidRecord({ namespace: "audit", issues: ["action: expected string"] }));
  expect(await backend.records.get("audit", "bad")).toBeNull();
  expect((await backend.records.list({ namespace: "audit" })).items).toEqual([]);
  await backend.close();
});

it("stores the schema output: defaults are applied on append", async () => {
  const backend = createMemoryBackend();
  const records = createRecords(backend.records);
  records.define(audit);
  const saved = await records.append(audit, { id: "a", scope: { userId: "u" }, data: { action: "login" } });
  expect(saved.data).toEqual({ action: "login", level: "info" });
  expect((await backend.records.get("audit", "a"))?.data).toEqual({ action: "login", level: "info" });
  expect(await records.get(audit, "a", { scope: { userId: "u" } })).toEqual(saved);
  expect(await records.get(audit, "a", { scope: { userId: "other" } })).toBeNull();
  expect((await records.list(audit, { scope: { userId: "u" } })).items).toEqual([saved]);
  await backend.close();
});

it("fails get and list with InvalidData for a stored row that no longer matches, leaving the row unchanged", async () => {
  const backend = createMemoryBackend();
  const records = createRecords(backend.records);
  records.define(audit);
  const raw = await backend.records.append({ namespace: "audit", id: "old", data: { action: 7 } });
  await expect(records.get(audit, "old")).rejects.toMatchObject(
    invalidRecord({ namespace: "audit", id: "old" }),
  );
  await expect(records.list(audit)).rejects.toMatchObject(
    invalidRecord({ namespace: "audit", id: "old" }),
  );
  expect(await backend.records.get("audit", "old")).toEqual(raw);
  await backend.close();
});

it("rejects a record whose schema output does not parse again, without storing it", async () => {
  const backend = createMemoryBackend();
  const records = createRecords(backend.records);
  const counted = records.define(defineRecord({
    namespace: "counted",
    schema: z.string().transform((value) => value.length),
  }));
  await expect(records.append(counted, { id: "x", data: "abc" })).rejects.toMatchObject({
    code: "InvalidConfiguration",
  });
  expect(await backend.records.get("counted", "x")).toBeNull();
  await backend.close();
});

it("requires a registered definition and rejects another schema for the same namespace", async () => {
  const backend = createMemoryBackend();
  const records = createRecords(backend.records);
  await expect(records.append(audit, { data: { action: "a" } })).rejects.toMatchObject({
    code: "RegistrationConflict",
  });
  expect(records.define(audit)).toBe(audit);
  expect(records.define(audit)).toBe(audit);
  expect(records.definition("audit")).toBe(audit);
  expect(records.definition("missing")).toBeUndefined();
  const other = defineRecord({ namespace: "audit", schema: z.string() });
  expect(() => records.define(other)).toThrow(expect.objectContaining({ code: "RegistrationConflict" }));
  await expect(records.get(other, "x")).rejects.toMatchObject({ code: "RegistrationConflict" });
  await backend.close();
});

it("rejects two Controller definitions of one namespace with different schemas", () => {
  expect(() =>
    controllerWith({ records: [audit, defineRecord({ namespace: "audit", schema: z.string() })] }),
  ).toThrow(expect.objectContaining({ code: "RegistrationConflict" }));
});

it("lets plugins define records and use Controller-registered ones after readiness", async () => {
  const notes = defineRecord({ namespace: "notes", schema: z.object({ text: z.string() }) });
  let storage!: PluginContext["storage"];
  const controller = controllerWith({
    records: [audit],
    plugins: [{
      id: "records-consumer",
      setup(tessar) {
        storage = tessar.storage;
        storage.records.define(notes);
        expect(() => storage.records.define(defineRecord({ namespace: "audit", schema: z.number() })))
          .toThrow(expect.objectContaining({ code: "RegistrationConflict" }));
        tessar.hook(ready, async () => {
          await storage.records.append(notes, { id: "n", data: { text: "hi" } });
        });
      },
    }],
  });
  try {
    await controller.initialize();
    expect((await storage.records.get(notes, "n"))?.data).toEqual({ text: "hi" });
    const row = await storage.records.append(audit, { data: { action: "login" } });
    expect((await storage.records.list(audit)).items).toEqual([row]);
    expect(storage.records.definition("notes")).toBe(notes);
  } finally {
    await controller.dispose();
  }
  await expect(storage.records.list(notes)).rejects.toMatchObject({ code: "ControllerNotReady" });
});

it("keeps a namespace registered for every plugin that defined it when another plugin detaches", async () => {
  const storages: PluginContext["storage"][] = [];
  const definer = (id: string) => ({
    id,
    setup(tessar: PluginContext) {
      tessar.storage.records.define(audit);
      storages.push(tessar.storage);
    },
  });
  const controller = controllerWith({ plugins: [definer("first"), definer("second")] });
  try {
    await controller.initialize();
    await controller.plugins.detach("first");
    const second = storages[1]!;
    const row = await second.records.append(audit, { id: "kept", data: { action: "login" } });
    expect(await second.records.get(audit, "kept")).toEqual(row);
    expect((await second.records.list(audit)).items).toEqual([row]);
    expect(second.records.definition("audit")).toBe(audit);
  } finally {
    await controller.dispose();
  }
});

it("does not make a record definition a continuation requirement", async () => {
  const memory = createMemoryBackend();
  // Both Controllers share the backend; each one closes the backend it registered when it is disposed.
  const backend = { ...memory, close: async () => {} };
  const storage = { id: "storage", setup(tessar: PluginContext) { tessar.storage.register(backend); } };
  const ask = defineTool({
    name: "ask", description: "Ask", inputSchema: z.object({}),
    payloadSchema: z.json(), responseSchema: z.json(),
    execute: (_input, context) => context.suspend("Choose"),
  });
  // Untyped, so the stored interrupt resumes on the second Agent.
  const agentFor = (scripts: ConstructorParameters<typeof ScriptedProvider>[0]): Agent =>
    new Agent({ id: "agent", tools: { ask }, model: new ScriptedProvider(scripts) });
  const firstAgent = agentFor([{ response: { message: MessageCodec.encode(new AssistantMessage([
    { type: "tool-call", toolName: "ask", toolCallId: "call", arguments: {} },
  ])) } }]);
  const first = new Controller({ id: "first", agent: firstAgent, plugins: [storage], records: [audit] });
  await first.initialize();
  const suspended = await firstAgent.generate("ask");
  expect(suspended.status).toBe("suspended");
  await first.dispose();
  const secondAgent = agentFor([{ text: "done" }]);
  const second = new Controller({ id: "second", agent: secondAgent, plugins: [storage] });
  try {
    await second.initialize();
    const resumed = await secondAgent.generate({ resume: { interrupt: suspended.interrupt!, value: "yes" } });
    expect(resumed.status).toBe("completed");
  } finally {
    await second.dispose();
  }
  await memory.close();
});
