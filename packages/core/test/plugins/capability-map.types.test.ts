import { expectTypeOf, it } from "vitest";
import type { CapabilityOf, PluginContext, Tool } from "@tessar/core";

declare module "@tessar/core" {
  interface CapabilityMap {
    search: { find(query: string): string[] };
  }
}

it("types registry reads and writes from the declared kind", () => {
  const check = (tessar: PluginContext) => {
    tessar.registry.register("search", "x", { find: () => [] });
    tessar.hook("tool.before", (_event, context) => {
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
      tessar.registry.register("search", "x", 1);
    }
  };
  void check;
});

it("names the capability type of a kind", () => {
  expectTypeOf<CapabilityOf<"search">>().toEqualTypeOf<{ find(query: string): string[] }>();
  expectTypeOf<CapabilityOf<"undeclared">>().toEqualTypeOf<unknown>();
});
