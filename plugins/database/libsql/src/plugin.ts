import type { Plugin, PluginContext } from "@beavory/core";
import { createLibsqlBackend, type LibsqlStorageOptions } from "./backend.js";
export class LibsqlStoragePlugin implements Plugin {
  readonly id = "storage.libsql";
  constructor(private readonly options: LibsqlStorageOptions) { }
  async setup(beavory: PluginContext): Promise<void> {
    const backend = await createLibsqlBackend(this.options);
    try {
      beavory.storage.register(backend);
    } catch (error) {
      await backend.close().catch(() => { });
      throw error;
    }
  }
}
