import { expectTypeOf, test } from "vitest";
import type * as Core from "@beavory/core";
import type * as Client from "../src/index.js";
import type * as Wire from "../src/wire.js";

/** Every key of every member of a union. */
type KeysOf<T> = T extends unknown ? keyof T : never;

// Core is a test oracle only. Each hand-written mirror must name exactly core's fields, so a field added to core fails here.
test("client mirrors of core inputs take core's fields", () => {
  expectTypeOf<keyof Client.ExecutionOptions>().toEqualTypeOf<KeysOf<Core.AgentCallOptions>>();
  expectTypeOf<Exclude<keyof Client.SessionOptions, "signal">>().toEqualTypeOf<keyof Core.SessionOptions>();
  // Like core and `ExecutionOptions`, a Session is created with a model id or a ModelRef.
  expectTypeOf<Client.SessionOptions["model"]>().toEqualTypeOf<Client.ExecutionOptions["model"]>();
  expectTypeOf<KeysOf<Client.SignalInput>>().toEqualTypeOf<KeysOf<Core.SendSignalOptions>>();
  expectTypeOf<keyof Client.RecoverTarget>().toEqualTypeOf<keyof Core.RecoverTarget>();
});

test("client mirrors of core outputs are core's", () => {
  expectTypeOf<Wire.StreamLimits>().toEqualTypeOf<Core.StreamLimits>();
  expectTypeOf<Wire.Instruction>().toEqualTypeOf<Core.Instruction>();
  expectTypeOf<Wire.EventKind>().toEqualTypeOf<Core.EventKind>();
  expectTypeOf<Wire.EventContext>().toEqualTypeOf<Core.EventContext>();
});
