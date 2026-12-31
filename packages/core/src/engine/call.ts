import type { Controller } from "../controller.js";
import type { Agent, AgentCallOptions, StartInput } from "../agent.js";
import { HumanMessage } from "../messages/message.js";
import { inputMessages } from "../messages/codec.js";
import { fail, requireId, errorInfo } from "../errors.js";
import { immutable, type JsonObject } from "../helpers/json.js";
import { isModelAdapter, matchingAdapter } from "../models/stream.js";
import { mergeModelOptions } from "../models/options.js";
import { refOf, resolveModelSelection, unreachableProvider, useModelSelection, UNREACHABLE_PROVIDER } from "../models/selection.js";
import type { ModelAdapter, ModelRef, ModelSelection } from "../models/contract.js";
import { ThreadService } from "../state/threads.js";
import { prepareThread } from "../state/thread-operations.js";
import { standaloneRuntime, type ExecutionRuntime } from "./runtime.js";
import { trialOf, trialRuntime } from "./trial.js";
import type { Stream } from "./delivery.js";
import { retainStandalone } from "./continuation.js";
import { normalizeScope } from "../state/scope.js";

const MISSING_PROVIDER = "MissingProvider";
const MISSING_PROVIDER_MESSAGE = "Standalone execution requires an executable model instance";
const INVALID_CONFIGURATION = "InvalidConfiguration";

/**
 * The model a selection means for the Agent, read against its default model; an adapter of the same connection changes
 * model itself. Throws when nothing can run it.
 */
export function chooseModel(
  agent: Agent<any, any, any>,
  selection: ModelSelection,
  controller: Controller | undefined,
): { ref: ModelRef; adapter?: ModelAdapter } {
  const model = agent.defaultModel;
  const resolved = resolveModelSelection(selection, refOf(model));
  if (isModelAdapter(resolved)) return { ref: resolved.ref, adapter: resolved };
  const ref = refOf(resolved);
  if (
    isModelAdapter(model) &&
    model.ref.providerId === ref.providerId &&
    model.ref.connectionId === ref.connectionId
  ) {
    if (model.ref.modelId === ref.modelId) return { ref, adapter: model };
    if (model.withModel)
      return {
        ref,
        adapter: matchingAdapter(model.withModel(ref.modelId), ref),
      };
    if (typeof selection === "string")
      fail("UnsupportedModelSelection", "This adapter does not support changing the model ID");
  }
  if (!controller && typeof selection === "string")
    unreachableProvider(INVALID_CONFIGURATION, UNREACHABLE_PROVIDER.STANDALONE, selection, refOf(model));
  if (!controller) fail(MISSING_PROVIDER, MISSING_PROVIDER_MESSAGE);
  return { ref: useModelSelection(selection, refOf(model), () => controller.resolveModel(ref)).ref };
}

/** A continuation's model override, resolved like a start input's but without the Agent default. */
export function continuationModel(
  agent: Agent<any, any, any>,
  options: Pick<AgentCallOptions<any>, "model" | "modelOptions">,
  controller?: Controller,
): { model?: ModelRef; adapter?: ModelAdapter; modelOptions?: JsonObject } {
  const modelOptions = mergeModelOptions(undefined, options.modelOptions);
  if (options.model === undefined) return { modelOptions };
  const selected = chooseModel(agent, options.model, controller);
  return { model: immutable(selected.ref), adapter: selected.adapter, modelOptions };
}

export function callAgent(
  agent: Agent<any, any, any>,
  input: StartInput,
  options: AgentCallOptions<any>,
  bound?: Controller,
): Stream {
  const selected = chooseModel(agent, options.model ?? agent.getModel(), bound);
  // A trial of a Controller's Agent runs like a standalone one, with the Controller's plugins.
  const controller = trialOf(options.signal) ? undefined : bound;
  bound?.requireReady();
  const runtime: ExecutionRuntime = controller ?? (bound ? trialRuntime(bound) : standaloneRuntime(agent.id, agent.listTools()));
  let lifecycle: ReturnType<typeof retainStandalone> | undefined;
  try {
    const ref = immutable(selected.ref);
    requireId(ref.providerId, "provider id");
    requireId(ref.modelId, "model id");
    const modelOptions =
      mergeModelOptions(selected.adapter?.options, options.modelOptions) ??
      immutable({});
    const messages = inputMessages(
      typeof input === "string" ? new HumanMessage(input) : input,
    );
    const threadId = agent.ids.next("thread");
    const scope = normalizeScope(options.scope);
    lifecycle = controller
      ? undefined
      : retainStandalone(agent, threadId, runtime);
    const prepare = controller
      ? () =>
        prepareThread(controller, { scope }, threadId).then(
          () => { },
        )
      : () =>
        new ThreadService(runtime.backend, {
          next: (kind) =>
            kind === "thread" ? threadId : agent.ids.next(kind),
        })
          .create({ scope }, { agentId: agent.id })
          .then(() => { });
    const stream = agent.admit(
      {
        kind: "input",
        id: options.id,
        threadId,
        scope,
        input: messages,
        model: ref,
        adapter: selected.adapter,
        modelOptions,
        context: options.context,
        outputSchema: options.outputSchema,
        limits: options.limits,
        disabledTools: options.disabledTools,
        signal: options.signal,
      },
      { kind: "iterator" },
      prepare,
      runtime,
      lifecycle?.cleanup,
      lifecycle?.admitted,
    );
    return lifecycle?.bind(stream) ?? stream;
  } catch (error) {
    // No async resources are started before admission. Discard the empty host/backend.
    if (lifecycle) {
      void lifecycle
        .cleanup()
        .catch((cause) => runtime.report(errorInfo(cause)));
    } else if (!controller) {
      if (!runtime.sharedHooks) void runtime.hooks.dispose();
      void runtime.backend.close();
    }
    throw error;
  }
}
