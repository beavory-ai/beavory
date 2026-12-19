import type { Instruction } from "../instructions/instruction.js";
import type { MessageData } from "../messages/message.js";
import type { JsonObject } from "../helpers/json.js";
import type { ModelUsage } from "../trace/usage.js";
import type { MetadataResolver, Model } from "./profile.js";
export interface ModelRef {
  providerId: string;
  modelId: string;
  /** Non-secret identity of a concrete connection, when supplied by an adapter. */
  connectionId?: string;
}
export interface ModelConnectionDescriptor {
  providerId: string;
  connectionId: string;
  protocol: string;
  endpoint: string;
}
export interface ToolDescription {
  name: string;
  description: string;
  inputSchema: JsonObject;
}
/** Asks the provider for a final assistant text that is JSON matching `jsonSchema`. */
export interface ModelOutputFormat {
  name: string;
  jsonSchema: JsonObject;
  /** Provider strict mode; core never sets it. */
  strict?: boolean;
}
export interface ModelRequest {
  model: ModelRef;
  instructions: Instruction;
  messages: readonly MessageData[];
  tools: readonly ToolDescription[];
  options?: JsonObject;
  /** Structured output of the primary loop; an adapter that cannot honor it throws UnsupportedOption in validate(). */
  output?: ModelOutputFormat;
}
export interface ModelCallContext {
  signal: AbortSignal;
  /** Observation clock supplied by the runtime. */
  now?(): string;
  /** Transform an encoded JSON body immediately before invoking the provider SDK. */
  prepareRequest?(protocol: string, body: JsonObject): Promise<JsonObject>;
}
export interface ProviderRequest {
  model: ModelRef;
  protocol: string;
  attemptId: string;
  purpose: "primary" | "auxiliary";
  body: JsonObject;
}
export interface ModelResponse {
  message: MessageData;
  usage?: ModelUsage;
  finishReason?: string;
  providerRequestId?: string;
}
export interface PartIdentity {
  messageId: string;
  partId: string;
  partIndex: number;
}
export interface PartTiming {
  startedAt: string;
  boundary: "provider" | "observed";
}
export type ModelPartChunk =
  | {
      [K in "text" | "reasoning"]:
        | (PartIdentity & PartTiming & { type: `${K}.start` })
        | (PartIdentity & { type: `${K}.delta`; delta: string })
        | (PartIdentity &
            PartTiming & {
              type: `${K}.end`;
              endedAt: string;
              status: "completed" | "interrupted";
              text: string;
            });
    }["text" | "reasoning"]
  | (PartIdentity &
      PartTiming & {
        type: "tool.call.start";
        toolCallId: string;
        toolName: string;
      })
  | (PartIdentity &
      PartTiming & { type: "tool.call.end"; endedAt: string } & (
        | {
            status: "completed";
            toolCallId: string;
            toolName: string;
            arguments: JsonObject;
          }
        | { status: "interrupted"; toolCallId: string; toolName: string }
      ));
type PartPayload<C> = C extends ModelPartChunk ? Omit<C, "type"> : never;
export type PartEvent<N extends ModelPartChunk["type"]> = PartPayload<
  Extract<ModelPartChunk, { type: N }>
> & {
  attemptId: string;
  purpose: "primary" | "auxiliary";
  parentToolExecutionId: string | null;
};
export type ModelChunk =
  | ModelPartChunk
  | { type: "usage"; usage: ModelUsage }
  | { type: "response"; response: ModelResponse };
export interface ModelAdapter {
  readonly ref: ModelRef;
  readonly connection?: ModelConnectionDescriptor;
  readonly options?: object;
  /** Select another model without changing credentials, endpoint or client. */
  withModel?(modelId: string): ModelAdapter;
  /** Map a supported effort level into this adapter's native request options. */
  effortOptions?(level: string, options: JsonObject): JsonObject;
  validate(request: ModelRequest): void;
  stream(
    request: ModelRequest,
    context: ModelCallContext,
  ): AsyncIterable<ModelChunk>;
}
export interface ModelProviderRegistration {
  id: string;
  create(modelId: string): ModelAdapter;
  metadata?: MetadataResolver;
  endpoint?: string;
  metadataPartition?: string;
  catalogModelRef?: (ref: ModelRef) => ModelRef | null;
  catalogMappingVersion?: number;
}
/**
 * A model to run: an adapter, a Controller-resolved Model or ModelRef, or a string. A string is `"modelId"`, on the
 * provider and connection of the current selection, or `"providerId/modelId"` (split at the first slash).
 */
export type ModelSelection = ModelAdapter | Model | ModelRef | string;
/**
 * Provider packages declare the request options of the provider ids they register here, so `modelOptions` of a
 * `"provider/model"` selection is typed: `declare module "@tessar/core" { interface ModelOptionsMap { acme: AcmeOptions } }`.
 */
export interface ModelOptionsMap {}
type ProviderOptions<P> = P extends keyof ModelOptionsMap ? Partial<ModelOptionsMap[P]> : JsonObject;
/**
 * The `modelOptions` of a selection: an adapter's own options type, else its provider's `ModelOptionsMap` entry for a
 * ModelRef or `"provider/model"` literal, else `JsonObject`.
 */
export type ModelOptionsFor<S> = S extends { readonly options: infer O }
  ? Partial<O>
  : S extends { readonly providerId: infer P }
    ? ProviderOptions<P>
    : S extends `${infer P}/${string}`
      ? ProviderOptions<P>
      : JsonObject;
