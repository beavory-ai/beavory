import type { Agent } from "../agent.js";
import { fail, BeavoryError, errorInfo } from "../errors.js";
import type { MessageData } from "../messages/message.js";
import type { LoopContext } from "../loop.js";
import type {
  ExecutionContext,
  ExecutionFrame,
  ExecutionRequest,
} from "./frame.js";
import { LEASE_TTL_MS } from "../state/threads.js";
import type { ExecutionRuntime } from "./runtime.js";
import { CommitCoordinator, historyChange } from "../state/commit.js";
import type { CheckpointCause, Scope } from "../state/schema.js";
import type { StreamStatus } from "../trace/records.js";
import { normalizeScope } from "../state/scope.js";
import { InputCapacity } from "../helpers/input-capacity.js";

const ALREADY_TERMINAL = "AlreadyTerminal";

interface TransientMessage {
  after: string | null;
  message: MessageData;
}
interface Mailbox {
  capacity: InputCapacity;
  reservations: Map<string, () => void>;
  scope?: Scope;
  sessionOwned?: boolean;
  id: string;
  threadId: string;
  runtime: ExecutionRuntime;
  frame?: ExecutionFrame;
  admitted: boolean;
  ready: Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
  accepting: boolean;
  pending: MessageData[];
  applied: TransientMessage[];
  transientInput?: readonly MessageData[];
  order: string[];
  operations: Set<Promise<void>>;
  offline: Promise<void>;
  detaching?: Promise<void>;
  failure?: unknown;
}
const mailboxes = new WeakMap<Agent<any, any, any>, Map<string, Mailbox>>();

export function reserveSignals(
  agent: Agent<any, any, any>,
  request: ExecutionRequest,
  runtime: ExecutionRuntime,
): void {
  if (request.kind !== "input") return;
  const box = reserveTarget(agent, request.id!, request.threadId, runtime);
  box.scope = normalizeScope(request.scope ?? request.thread?.scope() ?? request.session?.scope());
  box.sessionOwned = !!request.session;
}

function reserveTarget(
  agent: Agent<any, any, any>,
  id: string,
  threadId: string,
  runtime: ExecutionRuntime,
): Mailbox {
  let entries = mailboxes.get(agent);
  if (!entries) mailboxes.set(agent, (entries = new Map()));
  const { promise: ready, resolve, reject } = Promise.withResolvers<void>();
  void ready.catch(() => { });
  const box: Mailbox = {
    capacity: new InputCapacity(),
    reservations: new Map(),
    id,
    threadId,
    runtime,
    admitted: false,
    ready,
    resolve() { box.admitted = true; resolve(); },
    reject,
    accepting: true,
    pending: [],
    applied: [],
    order: [],
    operations: new Set(),
    offline: Promise.resolve(),
  };
  entries.set(id, box);
  return box;
}

export function retainedSignals(
  agent: Agent<any, any, any>,
  id: string,
  threadId: string,
  runtime: ExecutionRuntime,
  sessionOwned: boolean,
): Mailbox {
  const existing = mailboxes.get(agent)?.get(id);
  const box = existing ?? reserveTarget(agent, id, threadId, runtime);
  if (!existing) box.sessionOwned = sessionOwned;
  box.resolve();
  return box;
}

export function bindSignals(
  context: ExecutionContext,
  frame: ExecutionFrame,
): void {
  let entries = mailboxes.get(context.agent);
  if (!entries) mailboxes.set(context.agent, (entries = new Map()));
  if (!entries.has(frame.stream.id)) {
    reserveTarget(
      context.agent,
      frame.stream.id,
      frame.cp.threadId,
      context.runtime,
    );
  }
  const box = entries.get(frame.stream.id)!;
  if (box.frame !== frame) box.failure = undefined;
  box.frame = frame;
  box.scope = frame.cp.state.scope;
  box.sessionOwned = frame.stream.directAgentId !== context.agent.id;
  frame.signals = box;
  if (frame.admitted) box.resolve();
}

/** Settles an abort waiting for this admission before the failed run's stream.error hooks, which a handler may await it from. */
export function failAdmission(agent: Agent<any, any, any>, id: string): void {
  const box = mailboxes.get(agent)?.get(id);
  if (box && !box.admitted) box.reject(endedBeforeSignals());
}

const endedBeforeSignals = () => new BeavoryError("InvalidTransition", "Execution ended before accepting signal input");

export function releaseSignals(
  agent: Agent<any, any, any>,
  id: string,
  outcome?: { status: StreamStatus },
  error?: unknown,
): void {
  const box = mailboxes.get(agent)?.get(id);
  if (!box) return;
  box.frame = undefined;
  if (outcome?.status === "suspended")
    return;
  box.accepting = false;
  box.reject(error ?? endedBeforeSignals());
  mailboxes.get(agent)!.delete(id);
}

export function findSignalTarget(
  agent: Agent<any, any, any>,
  target: { streamId?: string; threadId?: string },
): Mailbox | undefined {
  const entries = mailboxes.get(agent);
  return target.streamId !== undefined
    ? entries?.get(target.streamId)
    : [...(entries?.values() ?? [])].find(
      (entry) => entry.threadId === target.threadId,
    );
}

export function deliverSignal(
  context: ExecutionContext,
  box: Mailbox,
  message: MessageData,
  persist: boolean,
): void {
  if (!box.accepting)
    fail(ALREADY_TERMINAL, "Execution is no longer accepting signals");
  const release = box.capacity.reserve(message);
  box.reservations.set(message.id, release);
  box.order.push(message.id);
  const detaching = box.detaching;
  const operation = (async () => {
    await box.ready;
    await detaching;
    if (!box.accepting)
      fail(ALREADY_TERMINAL, "Execution is no longer accepting signals");
    if (box.frame) {
      await acceptSignal(context, box.frame, message, persist);
    } else {
      const next = box.offline.then(async () => {
        if (!box.accepting)
          fail(ALREADY_TERMINAL, "Execution is no longer accepting signals");
        if (box.frame) await acceptSignal(context, box.frame, message, persist);
        else await acceptSuspended(context, box, message, persist);
      });
      box.offline = next.catch(() => { });
      await next;
    }
  })().catch((error) => {
    release();
    box.reservations.delete(message.id);
    box.order = box.order.filter((id) => id !== message.id);
    const info = errorInfo(error);
    if (info.code !== "Cancelled") {
      box.failure ??= error;
      context.runtime.report(info, {
        streamId: box.id,
        threadId: box.threadId,
      });
    }
  });
  box.operations.add(operation);
  void operation
    .finally(() => box.operations.delete(operation))
    .catch(() => { });
}

/** Drain accepted writes before releasing the frame's ownership lease. */
export async function detachSignals(
  frame: ExecutionFrame,
  release: () => Promise<void>,
): Promise<void> {
  const box = frame.signals;
  if (!box) return release();
  let finish!: () => void;
  const pending = [...box.operations];
  box.detaching = new Promise<void>((done) => {
    finish = done;
  });
  try {
    await Promise.allSettled(pending);
    box.frame = undefined;
    await release();
  } finally {
    box.detaching = undefined;
    finish();
  }
}

export async function acceptSignal(
  context: ExecutionContext,
  frame: ExecutionFrame,
  message: MessageData,
  persist: boolean,
): Promise<void> {
  const box = frame.signals!;
  if (frame.sink.controller.signal.aborted)
    fail("Cancelled", "Execution is cancelled");
  if (!persist) {
    box.pending.push(message);
    return;
  }
  await context.commit(frame, "ExecutionTransition", () => {
    if (!frame.cp.execution) fail(ALREADY_TERMINAL, "Execution already ended");
    frame.cp.execution.pendingSignals = [
      ...(frame.cp.execution.pendingSignals ?? []),
      message,
    ];
  });
}

async function acceptSuspended(
  context: ExecutionContext,
  box: Mailbox,
  message: MessageData,
  persist: boolean,
): Promise<void> {
  const backend = box.runtime.backend;
  const lease = await backend.ownership.acquire({
    threadId: box.threadId,
    ownerToken: context.ids.next("owner"),
    ttlMs: LEASE_TTL_MS,
  });
  try {
    const head = await backend.threads.get(box.threadId);
    if (!head || head.activeStreamId !== box.id)
      fail(ALREADY_TERMINAL, "Execution is no longer current");
    const cp = (await backend.checkpoints.get(head.currentCheckpointId))!;
    if (!cp.execution?.pendingInterruptId)
      fail("RecoveryRequired", "Recover execution before delivering signal");
    if (!persist) {
      box.pending.push(message);
      return;
    }
    const { messages, ...state } = cp.state;
    const cause: CheckpointCause = "ExecutionTransition";
    await new CommitCoordinator(backend).commit(
      {
        commitId: context.ids.next("commit"),
        threadId: box.threadId,
        expectedRevision: cp.revision,
        checkpoint: {
          ...cp,
          id: context.ids.next("checkpoint"),
          parentCheckpointId: cp.id,
          revision: cp.revision + 1,
          createdAt: context.clock.now(),
          cause,
          state,
          execution: {
            ...cp.execution,
            pendingSignals: [...(cp.execution.pendingSignals ?? []), message],
          },
        },
        messages: historyChange(messages, messages, cause),
        records: [],
      },
      lease,
    );
  } finally {
    await backend.ownership.release(lease);
  }
}

async function settled(box: Mailbox): Promise<void> {
  while (box.operations.size) await Promise.allSettled([...box.operations]);
  if (box.failure !== undefined) throw box.failure;
}

/** Share suspended ownership with resume/recovery instead of racing their leases. */
export function attachSignals(
  context: ExecutionContext,
  threadId: string,
  prepare: () => Promise<ExecutionFrame>,
): Promise<ExecutionFrame> {
  const attach = async () => {
    const frame = await prepare();
    bindSignals(context, frame);
    return frame;
  };
  const box = findSignalTarget(context.agent, { threadId });
  if (!box || box.frame) return attach();
  const pending = box.offline.then(attach);
  box.offline = pending.then(
    () => { },
    () => { },
  );
  return pending;
}

export async function applySignals(
  frame: ExecutionFrame,
  context: LoopContext,
): Promise<boolean> {
  const box = frame.signals;
  if (!box) return false;
  await settled(box);
  const durable = [...(frame.cp.execution?.pendingSignals ?? [])];
  const transient = box.pending.slice();
  if (!durable.length && !transient.length) return false;
  const values = new Map(
    [...durable, ...transient].map((message) => [message.id, message]),
  );
  const order = [...values.keys()]
    .filter((id) => !box.order.includes(id))
    .concat(box.order);
  const ids = new Set(durable.map((message) => message.id));
  const prepared: MessageData[] = [],
    temporary: TransientMessage[] = [];
  let after = frame.cp.state.messages.at(-1)?.id ?? null;
  for (const id of order) {
    const message = values.get(id);
    if (!message) continue;
    const value = await context.prepareMessage(frame, message);
    if (ids.has(id)) {
      prepared.push(value);
      after = value.id;
    } else temporary.push({ after, message: value });
  }
  await context.commit(frame, "MessageCommitted", () => {
    frame.cp.state = {
      ...frame.cp.state,
      messages: [...frame.cp.state.messages, ...prepared],
    };
    frame.cp.execution!.pendingSignals = (
      frame.cp.execution!.pendingSignals ?? []
    ).filter((message) => !ids.has(message.id));
  });
  box.applied.push(...temporary);
  box.pending.splice(0, transient.length);
  for (const id of values.keys()) {
    box.reservations.get(id)?.();
    box.reservations.delete(id);
  }
  box.order = box.order.filter((id) => !values.has(id));
  for (const message of prepared)
    await context.hook(frame, "message.committed", {
      message,
      checkpointId: frame.cp.id,
    });
  return true;
}

export function signalMessages(frame: ExecutionFrame): readonly MessageData[] {
  const messages: MessageData[] = [];
  const overlays = frame.signals?.applied ?? [];
  messages.push(
    ...overlays
      .filter((entry) => entry.after === null)
      .map((entry) => entry.message),
  );
  for (const message of frame.cp.state.messages) {
    messages.push(message);
    messages.push(
      ...overlays
        .filter((entry) => entry.after === message.id)
        .map((entry) => entry.message),
    );
  }
  return messages;
}

/** Close acceptance atomically with the final pending-input check. */
export async function closeSignals(
  frame: ExecutionFrame,
  completed: boolean,
): Promise<boolean> {
  const box = frame.signals;
  if (!box) return true;
  await settled(box);
  if (
    completed &&
    ((frame.cp.execution?.pendingSignals?.length ?? 0) || box.pending.length)
  )
    return false;
  box.accepting = false;
  return true;
}

export async function clearSignals(agent: Agent<any, any, any>): Promise<void> {
  const entries = [...(mailboxes.get(agent)?.values() ?? [])];
  for (const box of entries) box.accepting = false;
  await Promise.allSettled(entries.map(settled));
  mailboxes.delete(agent);
}
