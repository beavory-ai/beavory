import { expectTypeOf, test } from "vitest";
import type { GraphRunStatus } from "@beavory/graph";
import { RUN_STATUSES } from "../src/graph/command.js";

test("--status accepts exactly the graph's run statuses", () => {
  expectTypeOf<(typeof RUN_STATUSES)[number]>().toEqualTypeOf<GraphRunStatus>();
});
