import type { Plugin, PluginContext } from "@tessar/core";
import { createCallEffect } from "./journal.js";
import { buildRunCode, type CodeModeOptions } from "./run-code.js";

const PLUGIN_ID = "code-mode";

export class CodeModePlugin implements Plugin {
  readonly id = PLUGIN_ID;
  readonly #options: CodeModeOptions;

  constructor(options: CodeModeOptions) {
    buildRunCode(options); // Validates the options now, not at initialization.
    this.#options = options;
  }

  setup(tessar: PluginContext): void {
    const journal = createCallEffect();
    tessar.effects.register(journal.effect);
    tessar.tools.register(buildRunCode(this.#options, journal));
  }
}
