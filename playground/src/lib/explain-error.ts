import type { ErrorInfo } from "@beavory/client";

type Shown = Pick<ErrorInfo, "message"> & Partial<Pick<ErrorInfo, "source" | "modelId" | "details">>;
/** What the server says instead of a message that may hold secrets. */
const HIDDEN_MESSAGE = "Runtime request failed", SERVER_ERROR = 500;
const MEANINGS: Readonly<Record<number, string>> = {
  400: "it does not accept the request",
  401: "the API key is missing or wrong",
  402: "it wants payment, so check the credits of your account there",
  403: "the API key may not use this model",
  404: "it does not know this model",
  408: "it took too long",
  413: "the request is too large",
  429: "too many requests, or the quota is used up",
};

/** The message of an error, with the one that a graph's node failed with; for a failed model call whose message the server hides, what its status tells. */
export function explainError({ source, message, modelId, details }: Shown): string {
  const cause = (details?.cause as Partial<ErrorInfo> | undefined)?.message;
  if (source !== "provider" || message !== HIDDEN_MESSAGE) return cause ? `${message}: ${cause}` : message;
  const status = typeof details?.status === "number" ? details.status : null, of = modelId ? ` for ${modelId}` : "";
  if (status === null) return `The call to the model provider failed${of}.`;
  const meaning = MEANINGS[status] ?? (status >= SERVER_ERROR ? "it has a problem of its own" : "");
  return `The model provider answered ${status}${of}${meaning && ": " + meaning}.`;
}
