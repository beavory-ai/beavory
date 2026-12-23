import { afterEach, expect, it, vi } from "vitest";
import { TessarError } from "../../src/errors.js";
import { stream as streamHooks } from "../../src/events/type.js";
import { MessageCodec } from "../../src/messages/codec.js";
import { HumanMessage } from "../../src/messages/message.js";
import { createMemoryBackend } from "../../src/state/memory-backend.js";
import type { Lease } from "../../src/state/storage-ports.js";
import { LEASE_RENEW_INTERVAL_MS, LEASE_TTL_MS } from "../../src/engine/frame.js";
import { MockRuntime } from "../../src/testing/mock-runtime.js";

// How often the tests advance the fake clock while they wait for an execution to settle.
const STEP_MS = 100;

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
  await vi.waitFor(() => expect(harness.provider.calls).toHaveLength(1));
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
    failures-- > 0 ? Promise.reject(new TessarError("StorageUnavailable", "pool timeout")) : original(lease, ttlMs));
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
  const run = await leasedExecution(() => Promise.reject(new TessarError("StorageUnavailable", "database down")));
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

it("ends with OwnershipLost at once when another owner took the thread", async () => {
  const run = await leasedExecution(() => Promise.reject(new TessarError("OwnershipLost", "Lease no longer owns thread")));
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
