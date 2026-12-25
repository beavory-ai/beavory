import { defineEffect, type JsonValue } from "@beavory/core";
import { z } from "zod";
import type { CallJournal } from "./run-code.js";

export const CALL_EFFECT_ID = "code-mode:call";
export const CALL_EFFECT_VERSION = 1;

interface CallInput {
  name: string;
  input: JsonValue;
}

/** The `code-mode:call` effect. Its `execute` runs the closure a `codemode` run bound to the effect key. */
export function createCallEffect(): CallJournal {
  const runs = new Map<string, () => Promise<JsonValue>>();
  const effect = defineEffect({
    id: CALL_EFFECT_ID,
    version: CALL_EFFECT_VERSION,
    // Core freezes the parsed input, so parse a copy to leave the script's value alone; no key is stripped.
    inputSchema: z.custom<CallInput>().transform((value) => structuredClone(value)),
    // Core checks that the output is JSON.
    outputSchema: z.custom<JsonValue>(),
    execute: (_input, { key }) => {
      const run = runs.get(key);
      if (run === undefined) throw new Error(`No codemode call is bound to effect key ${key}.`);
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
