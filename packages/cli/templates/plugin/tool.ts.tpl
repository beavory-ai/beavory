import type { Plugin, PluginContext, Tool } from "@beavory/core";

export class {{className}}Plugin implements Plugin {
  readonly id = "{{name}}";

  constructor(private readonly tool: Tool) {}

  setup(beavory: PluginContext): void {
    // Use beavory.defer() for resources this plugin creates.
    beavory.tools.register(this.tool);
  }
}
