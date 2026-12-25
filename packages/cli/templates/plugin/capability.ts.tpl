import type { Plugin, PluginContext } from "@beavory/core";

export class {{className}}Plugin implements Plugin {
  readonly id = "{{name}}";

  constructor(private readonly kind: string, private readonly value: unknown) {}

  setup(beavory: PluginContext): void {
    // Use beavory.defer() for resources this plugin creates.
    beavory.registry.register(this.kind, this.id, this.value);
  }
}
