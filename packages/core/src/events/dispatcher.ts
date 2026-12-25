import { BeavoryError, errorInfo } from "../errors.js";
import {
  EventEnvelope,
  type AnyEvent,
  type EventContext,
  type PayloadOf,
  type ResultOf,
  type EventKind,
} from "./definition.js";
import type { CapabilityOf, HookContext } from "../plugins/context.js";
import type { RegistryLease } from "../plugins/registry.js";
import type { ProviderRequest } from "../models/contract.js";
import { validateProviderRequest } from "../models/provider-request.js";
import { isTerminalDecision, mergeDecision, validateDecision } from "./decision.js";
import { PluginStateAccess } from "../state/plugin-state.js";
import { attempt } from "../helpers/attempt.js";

/** Framework failures a hook must not swallow: the caller recovers from them. */
const RECOVERY_CODES = ["StorageUnavailable", "CommitConflict", "OwnershipLost"];
/** Whether a hook's failure is one of core's own recovery failures; false, not a throw, for one whose reads throw. */
function isRecoveryFailure(cause: unknown): boolean {
  return attempt(() => BeavoryError.isInstance(cause) && cause.source === "beavory" && RECOVERY_CODES.includes(cause.code), false);
}

export async function dispatch<D extends AnyEvent>(
  lease: RegistryLease,
  definition: D,
  payload: PayloadOf<D>,
  context: Partial<HookContext> & EventContext,
  diagnostics: (
    error: ReturnType<typeof errorInfo>,
    context?: EventContext,
  ) => void,
  kind: EventKind = "notification",
): Promise<ResultOf<D>> {
  const hookContext: HookContext & EventContext = {
    ...context,
    registry: Object.freeze({
      get: <K extends string>(kind: K, id: string) => lease.find<CapabilityOf<K>>(kind, id),
      list: <K extends string>(kind: K) => Object.freeze(lease.list(kind)),
    }),
  };
  let current: unknown =
    kind === "transformation" ? payload : context.initialDecision;
  if (definition === "provider.request")
    current = validateProviderRequest(payload, payload as ProviderRequest);
  if (kind === "decision") validateDecision(definition, current);
  let handlerIndex = -1;
  const allowed = context.allowedHandlerIds as readonly string[] | undefined;
  const handlers = lease.handlers.filter(
    (h) => h.name === definition && (!allowed || allowed.includes(h.id)),
  );
  if (allowed)
    handlers.sort((a, b) => allowed.indexOf(a.id) - allowed.indexOf(b.id));
  for (const registration of handlers) {
    handlerIndex++;
    if (handlerIndex < ((context.startIndex as number | undefined) ?? 0))
      continue;
    if (kind === "decision" && isTerminalDecision(current)) break;
    if (
      context.signal?.aborted &&
      kind !== "notification" &&
      kind !== "barrier"
    )
      throw new BeavoryError("Cancelled", "Execution cancelled");
    try {
      const event = new EventEnvelope(
        definition,
        kind === "transformation" ? current : payload,
        context,
      );
      const state = hookContext.state;
      const result = await registration.handler(
        event,
        state instanceof PluginStateAccess
          ? { ...hookContext, state: state.forPlugin(registration.pluginId) }
          : hookContext,
      );
      if (kind === "decision") validateDecision(definition, result);
      if (kind === "transformation" && result !== undefined)
        current =
          definition === "provider.request"
            ? validateProviderRequest(result, payload as ProviderRequest)
            : result;
      if (kind === "decision" && result !== undefined) {
        current = mergeDecision(current, result);
        if (context.onDecision)
          await (
            context.onDecision as (entry: {
              handlerId: string;
              index: number;
              decision: unknown;
            }) => Promise<void>
          )({
            handlerId: registration.id,
            index: handlerIndex,
            decision: current,
          });
        if ((result as { decision?: string }).decision === "suspend") break;
      }
    } catch (cause) {
      if (isRecoveryFailure(cause)) throw cause;
      const error =
        cause !== null && typeof cause === "object"
          ? cause
          : new Error(String(cause), { cause });
      const info = errorInfo(error, {
        source: "plugin",
        pluginId: registration.pluginId,
        eventId: definition,
      });
      if (kind !== "notification") throw error;
      try {
        diagnostics(info, context);
      } catch {
        /* diagnostics cannot control execution */
      }
    }
  }
  return current as ResultOf<D>;
}
