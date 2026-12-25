import { defineInterruption, tool, ToolDecision, type Plugin, type PluginContext } from "@beavory/core";
import { z } from "zod";

const PLUGIN_ID = "tool-approval";
const APPROVAL_ID = `${PLUGIN_ID}:confirm`;
const INTERRUPTION_VERSION = 1;
const APPROVAL_RESPONSE = z.object({ approved: z.boolean() }).strict();

const approval = defineInterruption({
  id: APPROVAL_ID,
  version: INTERRUPTION_VERSION,
  payloadSchema: z.object({ toolName: z.string(), arguments: z.record(z.string(), z.json()) }),
  responseSchema: APPROVAL_RESPONSE,
  resolve: response => response.approved
    ? ToolDecision.allow()
    : ToolDecision.deny("The user declined this action."),
});

// Lists the interruption in every typed Agent's interrupts, so `resume` takes `{ approved }` for it.
declare module "@beavory/core" {
  interface InterruptionMap {
    [APPROVAL_ID]: typeof approval;
  }
}

export class ToolApprovalPlugin implements Plugin {
  readonly id = PLUGIN_ID;
  readonly configurationId: string;
  private readonly tools: ReadonlySet<string>;

  constructor(toolNames: readonly string[]) {
    this.tools = new Set(toolNames);
    this.configurationId = JSON.stringify([...this.tools].sort());
  }

  setup(beavory: PluginContext): void {
    beavory.interruptions.register(approval);
    beavory.hook(tool.before, (event, execution) => {
      if (!this.tools.has(event.payload.tool.name)) return;
      return execution.suspend(approval, {
        toolName: event.payload.tool.name,
        arguments: event.payload.arguments as Record<string, z.core.util.JSONType>,
      });
    });
  }
}
