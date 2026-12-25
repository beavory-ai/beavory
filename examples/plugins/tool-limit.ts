import { tool, ToolDecision, type Plugin, type PluginContext } from "@beavory/core";
import { z } from "zod";

/** The most calls of each tool in one answer, by tool name. */
export type ToolLimits = Readonly<Record<string, number>>;

export class ToolLimitPlugin implements Plugin {
  readonly id = "tool-limit";
  private readonly limits: ReadonlyMap<string, number>;

  constructor(limits: ToolLimits) {
    this.limits = new Map(Object.entries(limits));
  }

  setup(beavory: PluginContext): void {
    const calls = beavory.state.define({
      namespace: "calls",
      version: 1,
      schema: z.record(z.string(), z.number().int()),
      initial: {},
    });

    beavory.hook(tool.before, (event, execution) => {
      const { name } = event.payload.tool;
      const limit = this.limits.get(name);
      if (limit === undefined || !event.streamId) return;

      // State owned by the stream starts empty for every answer.
      const answer = execution.state.withOwner({ type: "stream", id: event.streamId });
      const used = answer.get(calls)[name] ?? 0;
      if (used >= limit)
        return ToolDecision.deny(`${name} can run ${limit} times per answer. Answer with what you have.`);
      answer.update(calls, previous => ({ ...previous, [name]: used + 1 }));
    });
  }
}
