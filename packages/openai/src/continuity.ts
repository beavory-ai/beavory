import {
  canonicalJson,
  type ContentPart,
  type MessageData,
  type ModelConnectionDescriptor,
  type ModelRef,
  type ModelRequest,
} from "@beavory/core";

export const CONTINUITY_VERSION = 1;

export interface Continuity extends ModelRef {
  codec: string;
  version: typeof CONTINUITY_VERSION;
  connection?: ModelConnectionDescriptor;
}

/**
 * Opaque provider state is replayed only to the model, connection and protocol
 * that produced it, and only while the message content still equals what it
 * decodes to. Otherwise the codec rebuilds the message from its stored content,
 * so a Thread can switch models and hook edits to history take effect.
 */
export function replayable<T extends Continuity>(
  message: MessageData,
  codec: T["codec"],
  request: ModelRequest,
  connection: ModelConnectionDescriptor | undefined,
  decode: (state: T) => readonly ContentPart[],
): T | null {
  const state = message.providerState as unknown as T | undefined;
  if (
    message.role !== "assistant" ||
    !state ||
    typeof state !== "object" ||
    state.codec !== codec ||
    state.version !== CONTINUITY_VERSION ||
    state.providerId !== request.model.providerId ||
    state.modelId !== request.model.modelId ||
    state.connectionId !== request.model.connectionId ||
    (state.connection !== undefined &&
      (state.connection.endpoint !== connection?.endpoint ||
        state.connection.protocol !== connection?.protocol))
  )
    return null;
  try {
    return canonicalJson(decode(state)) === canonicalJson(message.content)
      ? state
      : null;
  } catch {
    // State this codec cannot decode is not replayable; the content is sent instead.
    return null;
  }
}
