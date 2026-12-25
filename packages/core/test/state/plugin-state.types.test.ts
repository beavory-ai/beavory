import { expectTypeOf, test } from "vitest";
import { z } from "zod";
import {
  definePluginState,
  type PluginContext,
  type PluginStateContext,
  type PluginStateDefinition,
} from "../../src/index.js";

// Nothing here runs: each check builds its values inside a function that is never called.
const schema = z.object({ count: z.number(), label: z.string().default("none") });
type Stored = { count: number; label: string };
const notes = definePluginState({ pluginId: "p", namespace: "notes", version: 1, schema, initial: { count: 0 } });

test("a definition is typed by its schema and requires one", () => {
  void ((beavory: PluginContext) => {
    expectTypeOf(notes).toEqualTypeOf<PluginStateDefinition<typeof schema>>();
    const defined = beavory.state.define({
      namespace: "notes",
      version: 2,
      schema,
      initial: { count: 0 },
      migrate: (value, fromVersion) => {
        expectTypeOf(value).toEqualTypeOf<unknown>();
        expectTypeOf(fromVersion).toEqualTypeOf<number>();
        return { count: 1 };
      },
      fork: (value) => {
        expectTypeOf(value).toEqualTypeOf<Stored>();
        return { count: value.count };
      },
    });
    expectTypeOf(defined).toEqualTypeOf<PluginStateDefinition<typeof schema>>();
    // @ts-expect-error a definition without a schema is rejected
    beavory.state.define({ namespace: "loose", version: 1, initial: { count: 0 } });
    // @ts-expect-error initial is the schema input
    beavory.state.define({ namespace: "wrong", version: 1, schema, initial: { count: "0" } });
    // @ts-expect-error migrate returns the schema input
    beavory.state.define({ namespace: "wrong", version: 2, schema, initial: { count: 0 }, migrate: () => ({ total: 1 }) });
  });
});

test("get returns the schema output and update takes its input", () => {
  void ((state: PluginStateContext) => {
    expectTypeOf(state.get(notes)).toEqualTypeOf<Stored>();
    state.update(notes, { count: 1 });
    state.update(notes, (previous) => {
      expectTypeOf(previous).toEqualTypeOf<Stored>();
      return { count: previous.count + 1 };
    });
    // @ts-expect-error a key the schema does not declare
    state.update(notes, { count: 1, title: "x" });
    // @ts-expect-error a value of the wrong type
    state.update(notes, { count: "1" });
    expectTypeOf(state.withOwner({ type: "stream", id: "s" }).get(notes)).toEqualTypeOf<Stored>();
  });
});

test("owned state reads the schema output and updates with its input", () => {
  void (async (state: PluginStateContext) => {
    const owned = state.owned({ type: "session", id: "s" });
    const read = await owned.read(notes);
    expectTypeOf(read.value).toEqualTypeOf<Stored>();
    const written = await owned.update(notes, read.revision, { count: 2 });
    expectTypeOf(written.value).toEqualTypeOf<Stored>();
    // @ts-expect-error a key the schema does not declare
    await owned.update(notes, read.revision, { count: 2, title: "x" });
  });
});
