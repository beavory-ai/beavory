import type { Controller } from "../controller.js";
import type {
  Agent,
  AgentCallOptions,
  StartInput,
  ModelSelection,
} from "../agent.js";
import { HumanMessage } from "../messages/message.js";
import { inputMessages } from "../messages/codec.js";
import { fail, requireId, errorInfo } from "../errors.js";
import { immutable, type JsonObject } from "../helpers/json.js";
import { isModelAdapter, matchingAdapter } from "../models/stream.js";
import { mergeModelOptions } from "../models/options.js";
import type { ModelAdapter, ModelRef } from "../models/contract.js";
import { ThreadService } from "../state/threads.js";
import { prepareThread } from "../state/thread-operations.js";
import { standaloneRuntime } from "./runtime.js";
import type { Stream } from "./delivery.js";
import { retainStandalone } from "./continuation.js";
import { normalizeScope } from "../state/scope.js";

const MISSING_PROVIDER = "MissingProvider";
const MISSING_PROVIDER_MESSAGE = "Standalone execution requires an executable model instance";

export function refOf(model: ModelSelection): ModelRef {
  return "ref" in model ? model.ref : model;
}

function chooseModel(
  agent: Agent<any, any, any>,
  selection: ModelSelection | string,
): { ref: ModelRef; adapter?: ModelAdapter } {
  const model = agent.getModel();
  if (typeof selection === "string") {
    requireId(selection, "model id");
    if (isModelAdapter(model)) {
      if (selection === model.ref.modelId)
        return { ref: model.ref, adapter: model };
      if (!model.withModel)
        fail(
          "UnsupportedModelSelection",
          "This adapter does not support changing the model ID",
        );
      const adapter = matchingAdapter(model.withModel(selection), {
        ...model.ref,
        modelId: selection,
      });
      return { ref: adapter.ref, adapter };
    }
    return { ref: { ...refOf(model), modelId: selection } };
  }
  if (isModelAdapter(selection))
    return { ref: selection.ref, adapter: selection };
  const ref = refOf(selection);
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
  }
  return { ref };
}

/** A continuation's model override, resolved like a start input's but without the Agent default. */
export function continuationModel(
  agent: Agent<any, any, any>,
  options: Pick<AgentCallOptions<any>, "model" | "modelOptions">,
  controller?: Controller,
): { model?: ModelRef; adapter?: ModelAdapter; modelOptions?: JsonObject } {
  const modelOptions = mergeModelOptions(undefined, options.modelOptions);
  if (options.model === undefined) return { modelOptions };
  const selected = chooseModel(agent, options.model);
  if (!controller && !selected.adapter) fail(MISSING_PROVIDER, MISSING_PROVIDER_MESSAGE);
  const model = immutable(
    selected.adapter ? selected.ref : controller!.resolveModel(selected.ref).ref,
  );
  return { model, adapter: selected.adapter, modelOptions };
}

export function callAgent(
  agent: Agent<any, any, any>,
  input: StartInput,
  options: AgentCallOptions<any>,
  controller?: Controller,
): Stream {
  const selected = chooseModel(agent, options.model ?? agent.getModel());
  const runtime = controller ?? standaloneRuntime(agent.id, agent.listTools());
  let lifecycle: ReturnType<typeof retainStandalone> | undefined;
  try {
    controller?.requireReady();
    if (!controller && !selected.adapter)
      fail(MISSING_PROVIDER, MISSING_PROVIDER_MESSAGE);
    const ref = immutable(
      selected.adapter
        ? selected.ref
        : controller!.resolveModel(selected.ref).ref,
    );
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
            () => {},
          )
      : () =>
          new ThreadService(runtime.backend, {
            next: (kind) =>
              kind === "thread" ? threadId : agent.ids.next(kind),
          })
            .create({ scope })
            .then(() => {});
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
        signal: options.signal,
      },
      { kind: "iterator" },
      prepare,
      runtime,
      lifecycle?.cleanup,
      lifecycle?.admitted,
    );
    return lifecycle?.bind(stream, options.signal) ?? stream;
  } catch (error) {
    // No async resources are started before admission. Discard the empty host/backend.
    if (lifecycle) {
      void lifecycle
        .cleanup()
        .catch((cause) => runtime.report(errorInfo(cause)));
    } else if (!controller) {
      void runtime.hooks.dispose();
      void runtime.backend.close();
    }
    throw error;
  }
}
