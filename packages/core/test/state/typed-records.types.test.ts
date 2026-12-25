import { expectTypeOf, test } from "vitest";
import { z } from "zod";
import {
  defineRecord,
  type JsonValue,
  type Page,
  type PluginContext,
  type RecordDefinition,
  type StoredRecord,
} from "../../src/index.js";

// Nothing here runs: each check builds its values inside a function that is never called.
const schema = z.object({ action: z.string(), level: z.string().default("info") });
type Stored = { action: string; level: string };
const audit = defineRecord({ namespace: "audit", schema });

test("a record definition is typed by its schema", () => {
  expectTypeOf(audit).toEqualTypeOf<RecordDefinition<typeof schema>>();
  // @ts-expect-error a definition needs a schema
  void (() => defineRecord({ namespace: "loose" }));
});

test("append takes the schema input; reads return the schema output", () => {
  void (async (beavory: PluginContext) => {
    const records = beavory.storage.records;
    expectTypeOf(records.define(audit)).toEqualTypeOf<RecordDefinition<typeof schema>>();
    const saved = await records.append(audit, { id: "a", scope: { userId: "u" }, data: { action: "login" } });
    expectTypeOf(saved).toEqualTypeOf<StoredRecord<Stored>>();
    // @ts-expect-error data is the schema input
    await records.append(audit, { data: { action: 1 } });
    // @ts-expect-error unknown keys are rejected
    await records.append(audit, { data: { action: "a", actor: "u" } });
    expectTypeOf(await records.get(audit, "a")).toEqualTypeOf<StoredRecord<Stored> | null>();
    expectTypeOf(await records.list(audit, { limit: 10 })).toEqualTypeOf<Page<StoredRecord<Stored>>>();
    const row = await records.get(audit, "a");
    // @ts-expect-error the output has no such key
    void row?.data.actor;
  });
});

test("StoredRecord defaults to JSON data", () => {
  expectTypeOf<StoredRecord["data"]>().toEqualTypeOf<JsonValue>();
});
