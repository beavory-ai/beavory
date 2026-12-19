import type { Plugin, PluginContext } from "@tessar/core";
import {
  createConnection,
  selectClientOptions,
  CATALOG_MAPPING_VERSION,
  OpenAIChat,
  type OpenAIAPI,
  type OpenAIChatOptions,
} from "./provider.js";
import { OPENAI_PROVIDER_ID } from "./adapter.js";
export type OpenAIPluginOptions =
  | Omit<OpenAIChatOptions<"responses">, "model">
  | Omit<OpenAIChatOptions<"chat-completions">, "model">;
export class OpenAIPlugin implements Plugin {
  readonly id: string;
  private readonly providerId: string;
  private readonly options: OpenAIPluginOptions;

  constructor(options: OpenAIPluginOptions) {
    this.options = { ...options };
    this.providerId = options.providerId ?? OPENAI_PROVIDER_ID;
    this.id = "provider." + this.providerId;
  }

  setup(tessar: PluginContext): void {
    const options = this.options,
      id = this.providerId;
    const connection = createConnection(selectClientOptions(options), options.connectionId);
    let first: OpenAIChat<OpenAIAPI> | undefined;
    tessar.models.register({
      id,
      endpoint: connection.endpoint,
      metadataPartition: options.metadataPartition,
      catalogModelRef: connection.catalogModelRef,
      catalogMappingVersion: CATALOG_MAPPING_VERSION,
      create: (model) => {
        first ??= new OpenAIChat<OpenAIAPI>({ ...options, model }, connection);
        return first.ref.modelId === model ? first : first.withModel(model);
      },
    });
  }
}
