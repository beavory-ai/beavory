import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { BeavoryError } from "../../src/errors.js";
import { checkpoint as checkpointHooks, stream as streamHooks } from "../../src/events/type.js";
import { MessageCodec } from "../../src/messages/codec.js";
import { AssistantMessage, HumanMessage } from "../../src/messages/message.js";
import { createTool } from "../../src/tools/tool.js";
import { createMemoryBackend } from "../../src/state/memory-backend.js";
import type { Lease } from "../../src/state/storage-ports.js";
import { LEASE_RENEW_INTERVAL_MS } from "../../src/engine/frame.js";
import { LEASE_TTL_MS } from "../../src/state/threads.js";
import { MockRuntime } from "../../src/testing/mock-runtime.js";

// How often the tests advance the fake clock while they wait for an execution to settle.
const STEP_MS = 100;
/** The real-time budget for a step that does real I/O to start; vi.waitFor's 1 s default is too tight on a loaded machine. */
const WAIT_TIMEOUT_MS = 10_000;

afterEach(() => { vi.useRealTimers(); });

/** Runs one execution whose model waits for `release`, with `renew` standing in for the backend's lease renewal. */
async function leasedExecution(renew: (original: (lease: Lease, ttlMs: number) => Promise<Lease>, lease: Lease, ttlMs: number) => Promise<Lease>) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const backend = createMemoryBackend();
  const original = backend.ownership.renew.bind(backend.ownership);
  const renewals = vi.fn((lease: Lease, ttlMs: number) => renew(original, lease, ttlMs));
  backend.ownership.renew = renewals;
  let acquired: Lease | undefined;
  const acquire = backend.ownership.acquire.bind(backend.ownership);
  let watching = false;
  // The execution's own lease: the first one acquired after the thread exists.
  backend.ownership.acquire = async (request) => {
    const lease = await acquire(request);
    if (watching) acquired ??= lease;
    return lease;
  };
  let release!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  const harness = await MockRuntime.create({ backend, modelScripts: [{ gate, text: "done" }] });
  // When the execution's signal aborted, on the fake clock; settling afterwards takes real time the clock may advance by.
  let abortedAt: number | undefined;
  const stream = harness.provider.stream.bind(harness.provider);
  harness.provider.stream = (request, context) => {
    context.signal.addEventListener("abort", () => { abortedAt = Date.now(); }, { once: true });
    return stream(request, context);
  };
  const thread = await harness.createThread();
  watching = true;
  const execution = harness.admit({
    kind: "input", threadId: thread.id, input: [MessageCodec.encode(new HumanMessage("ask"))], model: { providerId: "mock", modelId: "test" },
  });
  let settledAt: number | undefined;
  const outcome = harness.collect(execution).then(
    (events) => ({ status: events.find((event) => event.type === streamHooks.end)?.payload.status as string, error: undefined as unknown }),
    (error: unknown) => ({ status: "error", error }),
  ).finally(() => { settledAt = Date.now(); });
  await vi.waitFor(() => expect(harness.provider.calls).toHaveLength(1), { timeout: WAIT_TIMEOUT_MS });
  const startedAt = Date.now();
  /** Advances the fake clock by `ms`, stopping early once the execution settled. */
  const advance = async (ms: number) => {
    for (let elapsed = 0; elapsed < ms && settledAt === undefined; elapsed += STEP_MS) await vi.advanceTimersByTimeAsync(STEP_MS);
  };
  return {
    harness, renewals, outcome, advance, release, startedAt,
    expiry: () => Date.parse(acquired!.expiresAt),
    settledAt: () => settledAt,
    abortedAt: () => abortedAt,
  };
}

it("keeps an execution running through a transient renew failure", async () => {
  let failures = 1;
  const run = await leasedExecution((original, lease, ttlMs) =>
    failures-- > 0 ? Promise.reject(new BeavoryError("StorageUnavailable", "pool timeout")) : original(lease, ttlMs));
  try {
    await run.advance(LEASE_TTL_MS * 2);
    expect(run.settledAt()).toBeUndefined();
    run.release();
    expect(await run.outcome).toMatchObject({ status: "completed" });
    expect(run.renewals.mock.calls.length).toBeGreaterThan(2);
    expect(vi.getTimerCount()).toBe(0);
  } finally { await run.harness.dispose(); }
});

it("ends with OwnershipLost before its lease expires when renewals keep failing", async () => {
  const run = await leasedExecution(() => Promise.reject(new BeavoryError("StorageUnavailable", "database down")));
  try {
    const expiry = run.expiry();
    await run.advance(LEASE_TTL_MS);
    const { error } = await run.outcome;
    expect(error).toMatchObject({ code: "OwnershipLost" });
    // It retried after the first failure and stopped only shortly before expiry.
    expect(run.renewals.mock.calls.length).toBeGreaterThan(1);
    expect(run.abortedAt()!).toBeLessThan(expiry);
    expect(run.abortedAt()!).toBeGreaterThan(run.startedAt + LEASE_RENEW_INTERVAL_MS);
    expect(vi.getTimerCount()).toBe(0);
  } finally { run.release(); await run.harness.dispose(); }
});

it("retries a renew failure whose code cannot be read, without an unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const listener = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", listener);
  const unreadable = () => Object.defineProperty(new BeavoryError("StorageUnavailable", "database down"), "code", {
    get() { throw new Error("getter boom"); },
  });
  const run = await leasedExecution(() => Promise.reject(unreadable()));
  try {
    const expiry = run.expiry();
    await run.advance(LEASE_TTL_MS);
    expect((await run.outcome).error).toMatchObject({ code: "OwnershipLost" });
    // Retried as a transient failure, then stopped by the deadline shortly before expiry.
    expect(run.renewals.mock.calls.length).toBeGreaterThan(1);
    expect(run.abortedAt()!).toBeLessThan(expiry);
    expect(run.abortedAt()!).toBeGreaterThan(run.startedAt + LEASE_RENEW_INTERVAL_MS);
    await new Promise((done) => setImmediate(done));
    expect(unhandled).toEqual([]);
  } finally { process.off("unhandledRejection", listener); run.release(); await run.harness.dispose(); }
});

it("ends with OwnershipLost at once when another owner took the thread", async () => {
  const run = await leasedExecution(() => Promise.reject(new BeavoryError("OwnershipLost", "Lease no longer owns thread")));
  try {
    await run.advance(LEASE_TTL_MS);
    expect((await run.outcome).error).toMatchObject({ code: "OwnershipLost" });
    expect(run.renewals).toHaveBeenCalledTimes(1);
    expect(run.abortedAt()! - run.startedAt).toBeLessThan(LEASE_RENEW_INTERVAL_MS + STEP_MS * 2);
  } finally { run.release(); await run.harness.dispose(); }
});

it("never runs two renewals at once", async () => {
  // The first renewal answers after longer than the renew interval.
  const slow = LEASE_RENEW_INTERVAL_MS + LEASE_RENEW_INTERVAL_MS / 5;
  let pending = 0, most = 0, first = true;
  const run = await leasedExecution(async (original, lease, ttlMs) => {
    most = Math.max(most, ++pending);
    try {
      if (first) {
        first = false;
        await new Promise((done) => setTimeout(done, slow));
      }
      return await original(lease, ttlMs);
    } finally { pending--; }
  });
  try {
    await run.advance(LEASE_RENEW_INTERVAL_MS * 3);
    expect(run.renewals).toHaveBeenCalledTimes(1);
    await run.advance(LEASE_TTL_MS * 2);
    expect(most).toBe(1);
    run.release();
    expect(await run.outcome).toMatchObject({ status: "completed" });
  } finally { await run.harness.dispose(); }
});

it("ends with OwnershipLost before its lease expires when a renewal never answers", async () => {
  const run = await leasedExecution(() => new Promise<Lease>(() => { }));
  try {
    const expiry = run.expiry();
    await run.advance(LEASE_TTL_MS);
    expect((await run.outcome).error).toMatchObject({ code: "OwnershipLost" });
    // One renewal, still pending: none overlaps it, and the deadline alone ends the execution.
    expect(run.renewals).toHaveBeenCalledTimes(1);
    expect(run.abortedAt()!).toBeLessThan(expiry);
    expect(vi.getTimerCount()).toBe(0);
  } finally { run.release(); await run.harness.dispose(); }
});

it("counts a resumed execution's lease from its acquire, however long the resume took before running", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  // The margin core keeps before a lease expires, and how long a checkpoint.committed handler takes on resume.
  const MARGIN_MS = 5_000, SLOW_HANDLER_MS = 8_000;
  const ask = createTool({
    name: "ask", description: "Ask", inputSchema: z.object({}), payloadSchema: z.json(), responseSchema: z.json(),
    execute: (_input, context) => context.suspend("question"),
  });
  let release!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  let slow = false, handlerStarted = false;
  const harness = await MockRuntime.create({
    tools: { ask },
    modelScripts: [
      { response: { message: MessageCodec.encode(new AssistantMessage([{ type: "tool-call", toolName: "ask", toolCallId: "call", arguments: {} }])) } },
      { gate, text: "done" },
    ],
    plugins: [{
      id: "slow-commit",
      setup(beavory) {
        beavory.hook(checkpointHooks.committed, async () => {
          if (!slow) return;
          slow = false;
          handlerStarted = true;
          await new Promise((done) => setTimeout(done, SLOW_HANDLER_MS));
        });
      },
    }],
  });
  // When the execution's signal aborted, on the fake clock; set before the first call, which binds the model.
  let abortedAt: number | undefined;
  const stream = harness.provider.stream.bind(harness.provider);
  harness.provider.stream = (request, context) => {
    context.signal.addEventListener("abort", () => { abortedAt = Date.now(); }, { once: true });
    return stream(request, context);
  };
  try {
    const thread = await harness.createThread();
    const suspended = (await harness.collect(harness.admit({
      kind: "input", threadId: thread.id, input: [MessageCodec.encode(new HumanMessage("ask"))], model: harness.provider.ref,
    }))).find((event) => event.type === streamHooks.suspended)!.payload.interrupt!;
    let acquired: Lease | undefined;
    const acquire = harness.backend.ownership.acquire.bind(harness.backend.ownership);
    harness.backend.ownership.acquire = async (request) => (acquired ??= await acquire(request));
    harness.backend.ownership.renew = () => Promise.reject(new BeavoryError("StorageUnavailable", "database down"));
    slow = true;
    let settled = false;
    const outcome = harness.collect(harness.admit({ kind: "resume", threadId: thread.id, interruptId: suspended.id, value: "yes" }))
      .catch((error: unknown) => error).finally(() => { settled = true; });
    // The resume does real I/O between its steps, so move the clock only once each step has started: waitFor keeps
    // the fake clock close to real time, while advancing freely could reach the deadline before the model is called.
    await vi.waitFor(() => expect(handlerStarted).toBe(true), { timeout: WAIT_TIMEOUT_MS });
    await vi.advanceTimersByTimeAsync(SLOW_HANDLER_MS);
    await vi.waitFor(() => expect(harness.provider.calls).toHaveLength(2), { timeout: WAIT_TIMEOUT_MS });
    for (let elapsed = 0; elapsed < LEASE_TTL_MS * 2 && !settled; elapsed += STEP_MS) await vi.advanceTimersByTimeAsync(STEP_MS);
    expect(await outcome).toMatchObject({ code: "OwnershipLost" });
    expect(abortedAt!).toBeLessThanOrEqual(Date.parse(acquired!.expiresAt) - MARGIN_MS);
  } finally { release(); await harness.dispose(); }
});
