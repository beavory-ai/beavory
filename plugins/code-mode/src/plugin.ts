import type { Plugin, PluginContext } from "@tessar/core";
import { createCallEffect } from "./journal.js";
import { buildRunCode, CODEMODE, type CodeModeOptions } from "./run-code.js";

const PLUGIN_ID = "code-mode";

declare module "@tessar/core" {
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

  async setup(tessar: PluginContext): Promise<void> {
    // Starts here so an unreachable engine fails initialization, not the first run.
    await this.#options.sandbox?.start();
    const journal = createCallEffect();
    tessar.effects.register(journal.effect);
    tessar.tools.register(buildRunCode(this.#options, journal));
  }
}
