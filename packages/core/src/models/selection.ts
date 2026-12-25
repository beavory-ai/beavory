import { BeavoryError, fail, requireId } from "../errors.js";
import type { ModelAdapter, ModelRef, ModelSelection } from "./contract.js";
import type { Model } from "./profile.js";

const INVALID_CONFIGURATION = "InvalidConfiguration";
const MISSING_PROVIDER = "MissingProvider";
const PROVIDER_SEPARATOR = "/";
/** Why a string selection's provider cannot run; completed by `unreachableProvider`. */
export const UNREACHABLE_PROVIDER = {
  NOT_REGISTERED: "which is not registered",
  STANDALONE: "which needs a Controller's model providers; a standalone Agent runs only its adapter's provider",
} as const;
const SLASH_ID_HINT = "; a model id that contains a slash is written after its provider: ";

export function refOf(model: ModelAdapter | Model | ModelRef): ModelRef {
  return "ref" in model ? model.ref : model;
}

/** Fails naming the provider a string selection was read as and, for a slash id, its provider-first spelling. */
export function unreachableProvider(
  code: string,
  reason: string,
  selection: string,
  current: ModelRef | null,
): never {
  const { providerId } = refOf(resolveModelSelection(selection, current));
  const hint = current && selection.includes(PROVIDER_SEPARATOR) && providerId !== current.providerId
    ? SLASH_ID_HINT + JSON.stringify(current.providerId + PROVIDER_SEPARATOR + selection)
    : "";
  fail(code, `Model "${selection}" names provider "${providerId}", ${reason}${hint}`);
}

/** Resolves the selection for `use`; a string whose provider is not registered fails through `unreachableProvider`. */
export function useModelSelection<T>(
  selection: ModelSelection,
  current: ModelRef | null,
  use: (resolved: ModelAdapter | Model | ModelRef) => T,
): T {
  const resolved = resolveModelSelection(selection, current);
  try {
    return use(resolved);
  } catch (error) {
    if (typeof selection === "string" && error instanceof BeavoryError && error.code === MISSING_PROVIDER)
      unreachableProvider(MISSING_PROVIDER, UNREACHABLE_PROVIDER.NOT_REGISTERED, selection, current);
    throw error;
  }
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
