import type OpenAI from "openai";
import { createHash } from "node:crypto";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses";
import type { ChatCompletionCreateParamsStreaming } from "openai/resources/chat/completions/completions";
import {
  ProfileResolver,
  snapshotModelOptions,
  requireId,
  fail,
  type ModelProfile,
  type ModelProviderRegistration,
  type ModelRequest,
  type ModelCallContext,
  type ModelChunk,
  type JsonObject,
} from "@tessar/core";
import {
  OpenAIAdapter,
  createClient,
  clientKeys,
  OPENAI_API,
  OPENAI_ENDPOINT,
  OPENAI_PROVIDER_ID,
  type OpenAIOptions,
} from "./adapter.js";
import { OpenAIChatAdapter } from "./chat-adapter.js";

const UNSUPPORTED_OPTION = "UnsupportedOption";
const INVALID_CONFIGURATION = "InvalidConfiguration";
const ENDPOINT_HASH_ALGORITHM = "sha256";
export const CATALOG_MAPPING_VERSION = 1;

export type OpenAIModelOptions = Omit<
  ResponseCreateParamsStreaming,
  | "model"
  | "input"
  | "instructions"
  | "tools"
  | "stream"
  | "background"
  | "conversation"
  | "previous_response_id"
  | "context_management"
>;
declare module "@tessar/core" {
  interface ModelOptionsMap {
    /** Responses API options; a Chat Completions adapter types its own options. */
    [OPENAI_PROVIDER_ID]: OpenAIModelOptions;
  }
}
export type OpenAIAPI = "responses" | "chat-completions";
export type OpenAIChatModelOptions = Omit<
  ChatCompletionCreateParamsStreaming,
  | "model"
  | "messages"
  | "tools"
  | "stream"
  | "functions"
  | "function_call"
  | "n"
> & { n?: 1 };
type OptionsFor<A extends OpenAIAPI> = A extends "chat-completions"
  ? OpenAIChatModelOptions
  : OpenAIModelOptions;
export type OpenAIChatOptions<A extends OpenAIAPI = OpenAIAPI> =
  OpenAIOptions & {
    model: string;
    connectionId?: string;
  } & (A extends "chat-completions"
    ? { api: "chat-completions" } & OpenAIChatModelOptions
    : { api?: "responses" } & OpenAIModelOptions);

interface Connection {
  client: OpenAI;
  identity: string;
  resolver: ProfileResolver;
  endpoint: string;
  catalogModelRef: NonNullable<ModelProviderRegistration["catalogModelRef"]>;
}

export function selectClientOptions(options: OpenAIOptions): OpenAIOptions {
  return Object.fromEntries(
    clientKeys.filter((key) => options[key] !== undefined).map((key) => [key, options[key]]),
  ) as OpenAIOptions;
}

export function createConnection(options: OpenAIOptions, connectionId?: string): Connection {
  const client = createClient(options);
  const endpoint = client.baseURL.replace(/\/$/, "");
  const address = new URL(endpoint);
  return {
    client,
    identity: connectionId === undefined
      ? crypto.randomUUID()
      : requireId(connectionId, "connection id"),
    resolver: new ProfileResolver(),
    // SDK URLs may contain credentials; persist only their identity, not their secrets.
    endpoint: address.username || address.password || address.search || address.hash
      ? ENDPOINT_HASH_ALGORITHM + ":" + createHash(ENDPOINT_HASH_ALGORITHM).update(endpoint).digest("hex")
      : endpoint,
    catalogModelRef: (ref) => endpoint === OPENAI_ENDPOINT
      ? { providerId: "openai", modelId: ref.modelId }
      : null,
  };
}

export class OpenAIChat<
  A extends OpenAIAPI = "responses",
> extends OpenAIAdapter {
  readonly options: Readonly<OptionsFor<A>>;
  readonly api: A;
  private readonly chat?: OpenAIChatAdapter;
  private readonly clientOptions: OpenAIOptions;
  private readonly sharedConnection: Connection;
  private readonly registration: ModelProviderRegistration;

  constructor(configuration: OpenAIChatOptions<A> & { api?: A });
  /** @internal */
  constructor(
    configuration: OpenAIChatOptions<A> & { api?: A },
    connection: Connection,
  );
  constructor(
    configuration: OpenAIChatOptions<A> & { api?: A },
    connection?: Connection,
  ) {
    const {
      model,
      providerId = OPENAI_PROVIDER_ID,
      metadataPartition,
      connectionId,
      api = OPENAI_API.RESPONSES,
      strictOutput,
      ...fields
    } = configuration;
    if (api !== OPENAI_API.RESPONSES && api !== OPENAI_API.CHAT_COMPLETIONS)
      fail(INVALID_CONFIGURATION, "Choose responses or chat-completions");
    if (strictOutput !== undefined && typeof strictOutput !== "boolean")
      fail(INVALID_CONFIGURATION, "strictOutput must be a boolean");
    requireId(model, "model id");
    requireId(providerId, "provider id");
    const clientOptions = selectClientOptions(fields);
    const body = Object.fromEntries(
      Object.entries(fields).filter(
        ([key, value]) =>
          !clientKeys.includes(key as any) && value !== undefined,
      ),
    );
    for (const key of [
      "input",
      "messages",
      "instructions",
      "tools",
      "stream",
      "functions",
      "function_call",
    ])
      if (key in body)
        fail(UNSUPPORTED_OPTION, key + " is owned by the Agent runtime");
    if (
      body.background === true ||
      body.conversation != null ||
      body.previous_response_id != null ||
      body.context_management != null
    )
      fail(
        UNSUPPORTED_OPTION,
        "Background, provider-managed conversations and compaction are not supported by the Agent loop",
      );
    if (api === OPENAI_API.CHAT_COMPLETIONS && body.n != null && body.n !== 1)
      fail(UNSUPPORTED_OPTION, "An Agent consumes one Chat completion choice");
    const requestOptions = snapshotModelOptions(body);
    const selected = connection ?? createConnection(clientOptions, connectionId);
    const descriptor = Object.freeze({
      providerId,
      connectionId: selected.identity,
      protocol: api,
      endpoint: selected.endpoint,
    });
    super(
      { ...clientOptions, strictOutput },
      Object.freeze({
        providerId,
        modelId: model,
        connectionId: selected.identity,
      }),
      selected.client,
      descriptor,
    );
    this.options = requestOptions as Readonly<OptionsFor<A>>;
    this.api = api as A;
    if (api === OPENAI_API.CHAT_COMPLETIONS)
      this.chat = new OpenAIChatAdapter(
        { ...clientOptions, strictOutput },
        this.ref,
        selected.client,
        descriptor,
      );
    this.clientOptions = { ...clientOptions, providerId, metadataPartition, strictOutput };
    this.sharedConnection = selected;
    this.registration = {
      id: providerId,
      create: (modelId) => this.withModel(modelId),
      endpoint: selected.endpoint,
      metadataPartition: metadataPartition ?? selected.identity,
      catalogModelRef: selected.catalogModelRef,
      catalogMappingVersion: CATALOG_MAPPING_VERSION,
    };
  }

  withModel(modelId: string): OpenAIChat<A> {
    return new OpenAIChat<A>(
      {
        ...this.clientOptions,
        ...this.options,
        api: this.api,
        model: modelId,
      } as OpenAIChatOptions<A> & { api?: A },
      this.sharedConnection,
    );
  }

  effortOptions(level: string, options: JsonObject): JsonObject {
    const levels = [
      "none",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ] as const satisfies readonly Exclude<
      import("openai/resources/shared").ReasoningEffort,
      null
    >[];
    if (!(levels as readonly string[]).includes(level))
      fail(UNSUPPORTED_OPTION, "Unsupported OpenAI effort level: " + level);
    if (this.api === OPENAI_API.CHAT_COMPLETIONS)
      return { ...options, reasoning_effort: level };
    const reasoning = options.reasoning;
    return {
      ...options,
      reasoning: {
        ...(reasoning &&
          typeof reasoning === "object" &&
          !Array.isArray(reasoning)
          ? reasoning
          : {}),
        effort: level,
      },
    };
  }

  override validate(request: ModelRequest): void {
    if (this.chat) this.chat.validate(request);
    else super.validate(request);
  }

  override async *stream(
    request: ModelRequest,
    context: ModelCallContext,
  ): AsyncIterable<ModelChunk> {
    if (this.chat) yield* this.chat.stream(request, context);
    else yield* super.stream(request, context);
  }
  profile(): Readonly<ModelProfile> {
    return this.sharedConnection.resolver.current(this.ref, this.registration);
  }
  refreshProfile(
    options: { signal?: AbortSignal } = {},
  ): Promise<ModelProfile> {
    return this.sharedConnection.resolver.resolve(
      this.ref,
      this.registration,
      options.signal,
    );
  }
}
