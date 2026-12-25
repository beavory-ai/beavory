import type { Plugin, PluginContext } from "@beavory/core";
import { createCallEffect } from "./journal.js";
import { buildRunCode, CODEMODE, type CodeModeOptions } from "./run-code.js";

const PLUGIN_ID = "code-mode";

declare module "@beavory/core" {
  interface ToolMap {
    [CODEMODE]: ReturnType<typeof buildRunCode>;
  }
}

export class CodeModePlugin implements Plugin {
  readonly id = PLUGIN_ID;
  readonly #options: CodeModeOptions;

  constructor(options: CodeModeOptions) {
    buildRunCode(options); // Validates the options now, not at initialization.
    this.#options = options;
  }

  async setup(beavory: PluginContext): Promise<void> {
    // Starts here so an unreachable engine fails initialization, not the first run.
    await this.#options.sandbox?.start();
    const journal = createCallEffect();
    beavory.effects.register(journal.effect);
    beavory.tools.register(buildRunCode(this.#options, journal));
  }
}
