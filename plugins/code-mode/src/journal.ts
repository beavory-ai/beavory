import { defineEffect, type JsonValue } from "@tessar/core";
import type { CallJournal } from "./run-code.js";

export const CALL_EFFECT_ID = "code-mode:call";
export const CALL_EFFECT_VERSION = 1;

interface CallInput {
  name: string;
  input: JsonValue;
}

/** The `code-mode:call` effect. Its `execute` runs the closure a `run_code` run bound to the effect key. */
export function createCallEffect(): CallJournal {
  const runs = new Map<string, () => Promise<JsonValue>>();
  const effect = defineEffect<CallInput, JsonValue>({
    id: CALL_EFFECT_ID,
    version: CALL_EFFECT_VERSION,
    // Core freezes the parsed input, so parse a copy to leave the script's value alone.
    input: { jsonSchema: { type: "object" }, parse: (value) => structuredClone(value) as CallInput },
    output: { jsonSchema: {}, parse: (value) => value as JsonValue },
    execute: (_input, { key }) => {
      const run = runs.get(key);
      if (run === undefined) throw new Error(`No run_code call is bound to effect key ${key}.`);
      return run();
    },
  });
  return {
    effect,
    bind(key, run) {
      runs.set(key, run);
      return () => {
        if (runs.get(key) === run) runs.delete(key);
      };
    },
  };
}
