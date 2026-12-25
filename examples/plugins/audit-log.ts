import { open } from "node:fs/promises";
import { tool, type Plugin, type PluginContext } from "@beavory/core";

export class AuditLogPlugin implements Plugin {
  readonly id = "audit-log";
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  async setup(beavory: PluginContext): Promise<() => Promise<void>> {
    // Opened here, so a path that cannot be written fails at startup, not at the first tool call.
    const file = await open(this.path, "a");

    beavory.hook(tool.end, async event => {
      const { toolName, toolExecutionId, status, startedAt, endedAt, error } = event.payload;
      await file.appendFile(JSON.stringify({
        time: event.timestamp,
        scope: event.scope ?? {},
        threadId: event.threadId,
        toolExecutionId,
        toolName,
        status,
        durationMs: startedAt && endedAt ? Date.parse(endedAt) - Date.parse(startedAt) : null,
        error: error?.message ?? null,
      }) + "\n");
    });

    return () => file.close();
  }
}
