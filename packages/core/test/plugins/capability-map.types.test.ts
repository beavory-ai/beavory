import { expectTypeOf, it } from "vitest";
import type { CapabilityOf, PluginContext, Tool } from "@beavory/core";

declare module "@beavory/core" {
  interface CapabilityMap {
    search: { find(query: string): string[] };
  }
}

it("types registry reads and writes from the declared kind", () => {
  const check = (beavory: PluginContext) => {
    beavory.registry.register("search", "x", { find: () => [] });
    beavory.hook("tool.before", (_event, context) => {
      const one = context.registry.get("search", "x");
      expectTypeOf(one).toEqualTypeOf<{ find(query: string): string[] } | undefined>();
      expectTypeOf(context.registry.list("search")).toEqualTypeOf<
        readonly { find(query: string): string[] }[]
      >();
      expectTypeOf(context.registry.list("tool")).toEqualTypeOf<readonly Tool[]>();
      expectTypeOf(context.registry.get("undeclared", "x")).toEqualTypeOf<unknown>();
    });
    if (false) {
      // @ts-expect-error A declared kind rejects another value type
      beavory.registry.register("search", "x", 1);
    }
  };
  void check;
});

it("names the capability type of a kind", () => {
  expectTypeOf<CapabilityOf<"search">>().toEqualTypeOf<{ find(query: string): string[] }>();
  expectTypeOf<CapabilityOf<"undeclared">>().toEqualTypeOf<unknown>();
});
