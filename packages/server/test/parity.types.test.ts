import { expectTypeOf, test } from "vitest";
import type { AgentCallOptions, SendSignalOptions, Session, SessionCallOptions, SessionOptions } from "@tessar/core";
import { AGENT_CALL_OPTION_FIELDS, SESSION_CALL_OPTION_FIELDS } from "../src/http/protocol.js";
import { AGENT_SIGNAL_FIELDS } from "../src/http/routes/agents.js";
import { SESSION_CREATE_FIELDS, SESSION_SIGNAL_FIELDS } from "../src/http/routes/sessions.js";

/** Every key of every member of a union. */
type KeysOf<T> = T extends unknown ? keyof T : never;
/** A core call's options as JSON: the request's signal is the server's, and `outputSchema` travels as `outputJsonSchema`. */
type WireCallKeys<T> = Exclude<KeysOf<T>, "signal" | "outputSchema"> | "outputJsonSchema";

// Each server key list names exactly the keys of its core type, so a key added to core fails here until the server accepts it.
test("the server's accepted body keys are core's", () => {
  expectTypeOf<(typeof AGENT_CALL_OPTION_FIELDS)[number]>().toEqualTypeOf<WireCallKeys<AgentCallOptions>>();
  expectTypeOf<(typeof SESSION_CALL_OPTION_FIELDS)[number]>().toEqualTypeOf<WireCallKeys<SessionCallOptions>>();
  expectTypeOf<(typeof AGENT_SIGNAL_FIELDS)[number]>().toEqualTypeOf<KeysOf<SendSignalOptions>>();
  expectTypeOf<(typeof SESSION_SIGNAL_FIELDS)[number]>().toEqualTypeOf<KeysOf<Parameters<Session["sendSignal"]>[0]>>();
  expectTypeOf<(typeof SESSION_CREATE_FIELDS)[number]>().toEqualTypeOf<keyof SessionOptions>();
});
