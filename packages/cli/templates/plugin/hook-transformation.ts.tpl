import type { Plugin, PluginContext } from "@beavory/core";

export class {{className}}Plugin implements Plugin {
  readonly id = "{{name}}";

  setup(beavory: PluginContext): void {
    // Use beavory.defer() for resources this plugin creates.
    beavory.hook({{event}}, (event) => {
      // TODO: Handle this lifecycle event.
      return event.payload;
    });
  }
}
