import type { Plugin, PluginContext, ModelProviderRegistration } from "@beavory/core";

export class {{className}}Plugin implements Plugin {
  readonly id = "{{name}}";

  constructor(private readonly provider: ModelProviderRegistration) {}

  setup(beavory: PluginContext): void {
    // Use beavory.defer() for resources this plugin creates.
    beavory.models.register(this.provider);
  }
}
