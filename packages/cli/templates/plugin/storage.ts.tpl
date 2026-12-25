import type { Plugin, PluginContext, StorageBackend } from "@beavory/core";

export class {{className}}Plugin implements Plugin {
  readonly id = "{{name}}";

  constructor(private readonly backend: StorageBackend) {}

  setup(beavory: PluginContext): void {
    // Use beavory.defer() for resources this plugin creates.
    beavory.storage.register(this.backend);
  }
}
