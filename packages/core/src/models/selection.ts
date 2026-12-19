import { fail, requireId } from "../errors.js";
import type { ModelAdapter, ModelRef, ModelSelection } from "./contract.js";
import type { Model } from "./profile.js";

const INVALID_CONFIGURATION = "InvalidConfiguration";
const PROVIDER_SEPARATOR = "/";

export function refOf(model: ModelAdapter | Model | ModelRef): ModelRef {
  return "ref" in model ? model.ref : model;
}

/**
 * Reads a string selection: `"modelId"` keeps the provider and connection of `current`; `"providerId/modelId"` keeps
 * the connection only when the provider is the current one. Any other selection is returned as is.
 */
export function resolveModelSelection(
  selection: ModelSelection,
  current: ModelRef | null,
): ModelAdapter | Model | ModelRef {
  if (typeof selection !== "string") return selection;
  requireId(selection, "model id");
  const slash = selection.indexOf(PROVIDER_SEPARATOR);
  if (slash < 0) {
    if (!current)
      fail(INVALID_CONFIGURATION, `Model "${selection}" has no current model to take a provider from; write "providerId/modelId"`);
    return { ...current, modelId: selection };
  }
  const providerId = requireId(selection.slice(0, slash), "provider id");
  const modelId = requireId(selection.slice(slash + 1), "model id");
  return current?.providerId === providerId ? { ...current, modelId } : { providerId, modelId };
}
