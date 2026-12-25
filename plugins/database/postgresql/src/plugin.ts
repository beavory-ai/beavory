import type { Plugin, PluginContext } from "@beavory/core";
import {
  createPostgresqlBackend,
  type PostgresqlStorageOptions,
} from "./backend.js";

export class PostgresqlStoragePlugin implements Plugin {
  readonly id = "storage.postgresql";
  constructor(private readonly options: PostgresqlStorageOptions) { }
  async setup(beavory: PluginContext): Promise<void> {
    const backend = await createPostgresqlBackend(this.options);
    try {
      beavory.storage.register(backend);
    } catch (error) {
      await backend.close().catch(() => { });
      throw error;
    }
  }
}
