import type { Agent, AgentCallOptions, RecoverTarget } from "../agent.js";
import type { StreamOutcome } from "../events/type.js";
import type { Controller } from "../controller.js";
import { fail, errorInfo } from "../errors.js";
import type { Stream } from "./delivery.js";
import type { ExecutionRuntime } from "./runtime.js";
import type { JsonObject, JsonValue } from "../helpers/json.js";
import type { ModelAdapter, ModelRef } from "../models/contract.js";
import { cancelReasonOf } from "./abort.js";

const CANCELLED_CODE = "Cancelled";
const RECOVERY_UNSUPPORTED = "RecoveryUnsupported";

/** Call options with the model override already resolved by `continuationModel`. */
type ContinuationOptions = Omit<AgentCallOptions, "id" | "model" | "modelOptions"> & {
  model?: ModelRef;
  adapter?: ModelAdapter;
  modelOptions?: JsonObject;
};

interface AttachmentState {
  done: Promise<void>;
  /** Resolves once this attachment is admitted or ended. */
  settled: Promise<void>;
  closed: boolean;
  admitted: boolean;
  abortReason?: string;
  /** Aborted before a resume was on its way: the resume cannot take the suspended handle over. */
  abortedFirst?: boolean;
  unsubscribe?: () => void;
}
interface Continuation {
  runtime: ExecutionRuntime;
  current?: AttachmentState; // Admission tail, including rejected attempts.
  owner?: AttachmentState; // Last admitted handle owns waiting cancellation.
  canceling?: Promise<void>;
  disposal?: Promise<void>;
}
const runtimes = new WeakMap<Agent<any, any, any>, Map<string, Continuation>>();

export function standaloneFor(
  agent: Agent<any, any, any>,
  threadId: string,
): ExecutionRuntime | undefined {
  return runtimes.get(agent)?.get(threadId)?.runtime;
}

async function dispose(
  agent: Agent<any, any, any>,
  threadId: string,
  entry: Continuation,
): Promise<void> {
  entry.disposal ??= (async () => {
    try {
      await entry.runtime.hooks.dispose();
    } finally {
      entry.current?.unsubscribe?.();
      entry.owner?.unsubscribe?.();
      await entry.runtime.backend.close();
      if (runtimes.get(agent)?.get(threadId) === entry)
        runtimes.get(agent)!.delete(threadId);
    }
  })();
  return entry.disposal;
}

export async function cancelRetained(
  agent: Agent<any, any, any>,
  threadId: string,
  reason: string,
  action: (runtime?: ExecutionRuntime) => Promise<void>,
): Promise<void> {
  const entry = runtimes.get(agent)?.get(threadId);
  if (entry?.owner) entry.owner.abortReason = reason;
  await action(entry?.runtime);
  if (entry?.current?.closed) await dispose(agent, threadId, entry);
}

async function cancelWaiting(
  agent: Agent<any, any, any>,
  threadId: string,
  entry: Continuation,
  reason: string,
): Promise<void> {
  entry.canceling ??= (async () => {
    await entry.current?.done;
    if (entry.disposal) return entry.disposal;
    const head = await entry.runtime.backend.threads.get(threadId);
    if (head?.activeStreamId)
      await agent.cancel(threadId, head.activeStreamId, reason);
    await dispose(agent, threadId, entry);
  })().catch((error) => {
    // A cancel that failed, such as for a reason that cannot be stored, leaves the execution waiting, as under a Controller.
    entry.canceling = undefined;
    throw error;
  });
  return entry.canceling;
}

export function abortStandalone(agent: Agent<any, any, any>, threadId: string, reason: string): Promise<void> | undefined {
  const entry = runtimes.get(agent)?.get(threadId);
  return entry && cancelWaiting(agent, threadId, entry, reason);
}

export function retainStandalone(
  agent: Agent<any, any, any>,
  threadId: string,
  runtime: ExecutionRuntime,
) {
  let entries = runtimes.get(agent);
  if (!entries) runtimes.set(agent, (entries = new Map()));
  let entry = entries.get(threadId);
  if (!entry) entries.set(threadId, (entry = { runtime }));
  const retained = entry;
  const ready = entry.current?.done ?? Promise.resolve();
  const { promise: done, resolve: finish } = Promise.withResolvers<void>();
  const { promise: taken, resolve: take } = Promise.withResolvers<void>();
  const state: AttachmentState = {
    done,
    settled: Promise.race([done, taken]),
    closed: false,
    admitted: false,
  };
  entry.current = state;
  /** Cancels through the suspended handle once a newer continuation settles: admitted, it took the handle over. */
  const cancelHeld = (reason: string): Promise<void> | undefined => {
    if (retained.disposal || retained.owner !== state) return;
    const newest = retained.current!;
    return newest.closed || state.abortedFirst
      ? cancelWaiting(agent, threadId, retained, reason).catch((error) => {
        state.abortedFirst = false;
        runtime.report(errorInfo(error));
      })
      : newest.settled.then(() => cancelHeld(reason));
  };
  const close = () => {
    state.closed = true;
    finish();
  };
  return {
    ready,
    admitted(): void {
      retained.owner?.unsubscribe?.();
      retained.owner = state;
      state.admitted = true;
      take();
    },
    bind(stream: Stream, signal?: AbortSignal): Stream {
      const abort = stream.abort.bind(stream);
      stream.abort = (given) => {
        const reason = cancelReasonOf(given);
        if (state.closed) void cancelHeld(reason);
        else if (!retained.disposal) {
          state.abortReason = reason;
          state.abortedFirst ||= retained.current === state;
          abort(reason);
        }
      };
      if (signal) {
        const cancel = () => stream.abort(cancelReasonOf(signal.reason));
        state.unsubscribe = () => signal.removeEventListener("abort", cancel);
        if (signal.aborted) cancel();
        else signal.addEventListener("abort", cancel, { once: true });
      }
      return stream;
    },
    async cleanup(outcome?: StreamOutcome): Promise<void> {
      try {
        if (retained.disposal) return;
        if (!state.admitted) {
          state.unsubscribe?.();
          if (!retained.owner) await dispose(agent, threadId, retained);
          return;
        }
        if (retained.owner !== state) return;
        const head = await runtime.backend.threads.get(threadId);
        const waiting =
          outcome?.status === "suspended" ||
          (!!head?.activeStreamId &&
            (await runtime.queries.snapshot(threadId)).execution
              ?.pendingInterruptId);
        if (!waiting) return await dispose(agent, threadId, retained);
        if (!state.abortReason) return;
        // Aborted while it was suspending. Let go first: a resume that is on its way waits for this one to end.
        close();
        await cancelHeld(state.abortReason);
      } finally {
        close();
      }
    },
  };
}

export function resumeAgent(
  agent: Agent<any, any, any>,
  options: ContinuationOptions & { threadId: string; interruptId: string; value: JsonValue },
  controller?: Controller,
): Stream {
  controller?.requireReady();
  const entry = runtimes.get(agent)?.get(options.threadId);
  const runtime = controller ?? entry?.runtime;
  if (!runtime)
    fail(
      "ThreadNotFound",
      "Standalone execution is not retained by this Agent",
    );
  const lifecycle = controller
    ? undefined
    : retainStandalone(agent, options.threadId, runtime);
  try {
    const stream = agent.admit(
      {
        kind: "resume",
        threadId: options.threadId,
        interruptId: options.interruptId,
        value: options.value,
        model: options.model,
        adapter: options.adapter,
        modelOptions: options.modelOptions,
        context: options.context,
        outputSchema: options.outputSchema,
        limits: options.limits,
        signal: options.signal,
      },
      { kind: "iterator" },
      async () => {
        await lifecycle?.ready;
        if (entry?.canceling || entry?.disposal)
          fail(CANCELLED_CODE, "Waiting execution was canceled");
        await runtime.queries.requireThread(options.threadId, {
          scope: options.scope,
        });
      },
      runtime,
      lifecycle?.cleanup,
      lifecycle?.admitted,
    );
    return lifecycle?.bind(stream, options.signal) ?? stream;
  } catch (error) {
    void lifecycle
      ?.cleanup()
      .catch((cause) => runtime.report(errorInfo(cause)));
    throw error;
  }
}

/** Recovery reads the Thread from storage, so only a Controller-bound Agent can recover. */
export function recoverAgent(
  agent: Agent<any, any, any>,
  target: RecoverTarget,
  options: ContinuationOptions,
  controller?: Controller,
): Stream {
  if (!controller)
    fail(RECOVERY_UNSUPPORTED, "Recovery requires an Agent bound to a Controller");
  controller.requireReady();
  return agent.admit(
    {
      kind: "recover",
      threadId: target.threadId,
      streamId: target.streamId,
      model: options.model,
      adapter: options.adapter,
      modelOptions: options.modelOptions,
      context: options.context,
      outputSchema: options.outputSchema,
      limits: options.limits,
      signal: options.signal,
    },
    { kind: "iterator" },
    async () => {
      await controller.queries.requireThread(target.threadId, { scope: options.scope });
    },
    controller,
  );
}

export async function closeStandalone(agent: Agent<any, any, any>): Promise<void> {
  await Promise.all(
    [...(runtimes.get(agent) ?? [])].map(([id, entry]) =>
      cancelWaiting(agent, id, entry, "Agent shut down").finally(() => dispose(agent, id, entry)),
    ),
  );
}
