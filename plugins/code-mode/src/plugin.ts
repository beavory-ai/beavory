import { session as sessionHooks, stream as streamHooks, tool as toolHooks, type Plugin, type PluginContext, type Scope } from "@beavory/core";
import { createCallEffect } from "./journal.js";
import { buildRunCode, CODEMODE, type CodeModeOptions } from "./run-code.js";
import { ScopedSandboxes } from "./scoped-sandboxes.js";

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
    const { sandbox } = this.#options;
    const scoped = typeof sandbox === "function" ? new ScopedSandboxes(sandbox) : undefined;
    // Starts here so an unreachable engine fails initialization, not the first run. Those per scope start with their first script.
    if (typeof sandbox !== "function") await sandbox?.start();
    const journal = createCallEffect();
    beavory.effects.register(journal.effect);
    beavory.tools.register(buildRunCode(this.#options, journal, undefined, scoped));
    if (!scoped) return;
    beavory.hook(toolHooks.start, ({ payload, scope, sessionId, streamId }) => {
      if (payload.toolName === CODEMODE) scoped.claim(payload.toolExecutionId, sessionId ?? streamId!, (scope ?? {}) as Scope);
    });
    // An execution without a Session holds its sandbox only while it runs.
    for (const ended of [streamHooks.end, streamHooks.suspended] as const)
      beavory.hook(ended, ({ sessionId, streamId }) => sessionId === undefined ? scoped.release(streamId!) : undefined);
    beavory.hook(sessionHooks.closed, (_event, { session }) => scoped.release(session.id));
    beavory.defer(() => scoped.dispose());
  }
}
