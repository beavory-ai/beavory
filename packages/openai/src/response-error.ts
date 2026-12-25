import { APIConnectionError } from "openai";
import {
  assertJson,
  errorInfo,
  type JsonObject,
  type ModelRef,
} from "@beavory/core";

export const PROVIDER_INCOMPLETE = "ProviderIncomplete";
/** The model declined to give the structured output it was asked for. */
export const PROVIDER_REFUSAL = "ProviderRefusal";
export const REFUSAL_MESSAGE = "OpenAI model refused: ";

export function responseError(
  ref: ModelRef,
  message: string,
  code = "ProviderResponse",
): Error {
  const error = Object.assign(new Error(message), { code });
  errorInfo(error, { source: "provider", ...ref });
  return error;
}

/**
 * Marks the SDK's connection failure, and its timeout subclass that has no cause to tell, as retryable: a later attempt
 * may pass (core's rule C7, which also reads a network code anywhere in the cause chain).
 */
export function markConnectionRetryable(error: unknown): void {
  if (error instanceof APIConnectionError && !Object.hasOwn(error, "retryable"))
    Object.defineProperty(error, "retryable", { value: true });
}

export function functionArguments(value: string, ref: ModelRef): JsonObject {
  let args: unknown;
  try {
    args = JSON.parse(value);
    assertJson(args);
  } catch {
    throw responseError(ref, "Invalid function arguments");
  }
  if (!args || typeof args !== "object" || Array.isArray(args))
    throw responseError(ref, "Function arguments must be an object");
  return args as JsonObject;
}

export function functionIdentity(
  ref: ModelRef,
  id: unknown,
  name: unknown,
): { toolCallId: string; toolName: string } {
  if (typeof id !== "string" || !id || typeof name !== "string" || !name)
    throw responseError(ref, "Missing function identity");
  return { toolCallId: id, toolName: name };
}
