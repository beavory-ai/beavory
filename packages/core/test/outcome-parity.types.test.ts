import { expectTypeOf, test } from "vitest";
import type {
  Agent,
  PayloadOf,
  RuntimeState,
  StreamOutcome,
} from "../src/index.js";

test("generate, stream.end and stream.suspended carry one outcome type", () => {
  expectTypeOf<Awaited<ReturnType<Agent["generate"]>>>().toEqualTypeOf<StreamOutcome>();
  expectTypeOf<PayloadOf<"stream.end">>().toEqualTypeOf<StreamOutcome>();
  expectTypeOf<PayloadOf<"stream.suspended">>().toEqualTypeOf<StreamOutcome & { checkpointId: string }>();
});

test("RuntimeState carries each outcome field once, flat", () => {
  expectTypeOf<RuntimeState>().not.toHaveProperty("outcome");
  expectTypeOf<RuntimeState["usage"]>().toEqualTypeOf<StreamOutcome["usage"]>();
  expectTypeOf<RuntimeState["reason"]>().toEqualTypeOf<StreamOutcome["reason"]>();
  expectTypeOf<RuntimeState["interrupt"]>().toEqualTypeOf<StreamOutcome["interrupt"]>();
  expectTypeOf<RuntimeState["error"]>().toEqualTypeOf<StreamOutcome["error"]>();
  expectTypeOf<StreamOutcome["status"]>().toExtend<RuntimeState["status"]>();
});
