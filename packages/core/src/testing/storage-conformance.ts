import { describe, expect, it } from "vitest";
import type { StorageBackend, CommitBatch } from "../state/storage-ports.js";
import { CommitCoordinator } from "../state/commit.js";
import { ThreadService } from "../state/threads.js";
import type { Checkpoint, PluginStateSnapshot, RecordEntry, SessionRecord } from "../state/schema.js";
import { ForkService } from "../state/fork.js";
import { randomIds } from "../helpers/json.js";
import { compareOrdinal } from "../state/queries.js";
import { Thread } from "../thread.js";
import { MessageCodec } from "../messages/codec.js";
import { AssistantMessage, HumanMessage, ToolMessage, type MessageData } from "../messages/message.js";
import { createTool } from "../tools/tool.js";
import { z } from "zod";
import { aggregateUsage, normalizeUsage } from "../trace/usage.js";
import { MockRuntime } from "./mock-runtime.js";
import { definePluginState, PluginStateAccess } from "../state/plugin-state.js";
import { createRecords, defineRecord } from "../state/records.js";

const DECISION_RECORD = defineRecord({ namespace: "decisions", schema: z.object({ answer: z.string(), score: z.number().optional() }) });
const NOTES_STATE = definePluginState({ pluginId: "conformance", namespace: "notes", version: 1, schema: z.string().nullable(), initial: null });
export function initialBatch(threadId = "t1"): CommitBatch {
  return {
    commitId: "commit-" + threadId,
    threadId,
    expectedRevision: 0,
    checkpoint: {
      id: "cp-" + threadId,
      threadId,
      parentCheckpointId: null,
      revision: 1,
      schemaVersion: 1,
      createdAt: "2026-10-15T00:00:00.000Z",
      state: {
        scope: { userId: "u" },
        metadata: {},
        instructions: null,
        pluginStates: [],
      },
      execution: null,
      cause: "ThreadCreated",
    },
    messages: { keep: 0, append: [], openToolCalls: false },
    records: [],
  };
}
const human = (text: string, id: string): MessageData => MessageCodec.encode(new HumanMessage(text, { id }));
/** The commit after `previous`, on the same Thread. */
function nextBatch(previous: CommitBatch, suffix: string, messages: CommitBatch["messages"]): CommitBatch {
  const { checkpoint } = previous;
  return {
    ...previous, commitId: "commit-" + suffix, expectedRevision: checkpoint.revision, messages,
    checkpoint: { ...checkpoint, id: "cp-" + suffix, parentCheckpointId: checkpoint.id, revision: checkpoint.revision + 1 },
  };
}
const streamRecord = (threadId: string, id: string, status: "running" | "completed" = "running"): RecordEntry => ({
  kind: "streams", id, threadId, data: {
    id, agentId: "agent", threadId, scope: { userId: "u" },
    startedAt: "2026-10-15T00:00:00.000Z", endedAt: null, durationMs: null, error: null,
    triggerMessageId: null, status, reason: null,
    outputMessageIds: [], directUsage: aggregateUsage([]), output: null,
  }
});
const positionOf = (streamId: string): NonNullable<Checkpoint["execution"]> => ({
  streamId, turnId: null, phase: "BeforeTurn", model: { providerId: "test", modelId: "test" },
  baseInstructions: { sections: [] }, pendingToolExecutionIds: [], pendingInterruptId: null, handlerCursor: null,
  budgets: { turns: 0, modelAttempts: 0, toolCalls: 0, outputRetries: 0, limits: { maxTurns: 1, maxModelAttempts: 1, maxToolCalls: 1, outputRetries: 0 } },
  registryManifest: [], context: null, output: null,
});
const RECORD_KINDS = ["streams", "turns", "model_attempts", "tool_executions", "interrupts"] as const;
const SESSION_AGENT = "agent";
/** Everything a commit on `t1` could have changed, with the Sessions of `SESSION_AGENT`. */
const readThread = async (backend: StorageBackend) => ({
  thread: await backend.threads.get("t1", { includeDeleted: true }),
  checkpoints: await backend.checkpoints.list("t1"),
  records: await Promise.all(RECORD_KINDS.map((kind) => backend.executions.listRecords(kind, "t1"))),
  sessions: (await backend.sessions.page({ agentId: SESSION_AGENT })).items,
});
/** The checkpoint a first batch reads back as. */
const storedCheckpoint = ({ checkpoint, messages }: CommitBatch): Checkpoint =>
  ({ ...checkpoint, state: { ...checkpoint.state, messages: messages.append } });
export function storageConformance(
  name: string,
  factory: () => Promise<StorageBackend>,
): void {
  describe(name, () => {
    it("rejects missing, foreign and deleted Session selections without writing", async () => {
      const backend = await factory();
      const harness = await MockRuntime.create({ backend });
      try {
        const session = await harness.controller.createSession({ scope: { userId: "one" } });
        const previous = (await backend.sessions.get(session.id))!;
        const threads = new ThreadService(backend);
        const foreign = await threads.create({ scope: { userId: "other" } });
        const deleted = await threads.create({ scope: { userId: "one" } });
        await threads.delete(deleted.id);
        for (const selectedThreadId of ["missing-thread", foreign.id, deleted.id]) {
          await expect(backend.sessions.compareAndSet({
            ...previous, selectedThreadId, revision: previous.revision + 1,
          }, previous.revision)).rejects.toMatchObject({ code: "ThreadNotFound" });
          expect(await backend.sessions.get(session.id)).toEqual(previous);
        }
      } finally {
        await harness.dispose();
        await backend.close();
      }
    });
    it("retries a failed execution from its last position, rewinding its rows from failed to running", async () => {
      const backend = await factory();
      let runs = 0;
      const lookup = createTool({
        name: "lookup", description: "Lookup", inputSchema: z.object({}),
        execute: () => { runs++; return "found"; },
      });
      const call = MessageCodec.encode(new AssistantMessage([
        { type: "tool-call", toolName: "lookup", toolCallId: "call", arguments: {} },
      ]));
      const harness = await MockRuntime.create({
        backend, plugins: [{ id: "lookup", setup: (beavory) => beavory.tools.register(lookup) }], modelScripts: [
          { response: { message: call } }, { error: new Error("429 Provider returned error") }, { text: "answer" },
        ]
      });
      try {
        const thread = await harness.createThread();
        const input = [MessageCodec.encode(new HumanMessage("ask"))];
        const failed = harness.admit({ kind: "input", threadId: thread.id, model: harness.provider.ref, input });
        await harness.collect(failed);
        expect((await harness.records(failed.id!)).stream.status).toBe("failed");
        await harness.collect(harness.admit({ kind: "recover", threadId: thread.id, streamId: failed.id! }));
        const records = await harness.records(failed.id!);
        expect(records.stream).toMatchObject({ status: "completed", endedAt: expect.any(String), error: null });
        expect(records.turns.map((turn) => turn.status)).toEqual(["completed", "completed"]);
        expect(records.tools.map((tool) => tool.status)).toEqual(["succeeded"]);
        expect(records.attempts.map((attempt) => attempt.status).sort()).toEqual(["failed", "succeeded", "succeeded"]);
        expect(records.messages.map((message) => message.role)).toEqual(["user", "assistant", "tool", "assistant"]);
        expect(runs).toBe(1);
      } finally {
        await harness.dispose();
        await backend.close();
      }
    });
    it("lists execution records across a Thread with status-bound paging and isolation", async () => {
      const backend = await factory();
      const storedOutput = { answer: "kept", sources: ["a", "b"], score: 0.5, extra: null, nested: { ok: true } };
      const harness = await MockRuntime.create({ backend });
      try {
        for (const threadId of ["listed", "other"]) {
          const records: RecordEntry[] = [];
          const batch = { ...initialBatch(threadId), records };
          for (let index = 0; index < 3; index++) {
            const streamId = `${threadId}-stream-${index}`;
            const turnId = `${threadId}-turn-${index}`;
            const status = index === 0 ? "failed" : "completed";
            const timing = {
              startedAt: `2026-10-15T00:00:0${index}.000Z`,
              endedAt: null, durationMs: null, error: null,
            };
            batch.records.push(
              {
                kind: "streams", id: streamId, threadId, data: {
                  ...timing, id: streamId, agentId: "agent", threadId, scope: { userId: "u" },
                  triggerMessageId: null, status, reason: null,
                  outputMessageIds: [], directUsage: aggregateUsage([]),
                  output: index === 2 ? storedOutput : null,
                }
              },
              {
                kind: "turns", id: turnId, threadId, data: {
                  ...timing, id: turnId, streamId, scope: { userId: "u" },
                  index, contextRevision: 1, assistantMessageId: null,
                  status, reason: null, usage: aggregateUsage([]),
                }
              },
              {
                kind: "model_attempts", id: `${threadId}-attempt-${index}`, threadId, data: {
                  ...timing, id: `${threadId}-attempt-${index}`, streamId, turnId,
                  scope: { userId: "u" }, callId: `${threadId}-call-${index}`,
                  attemptIndex: 0, purpose: "primary", parentToolExecutionId: null,
                  providerId: "mock", modelId: "test", providerRequestId: null,
                  responseMessageId: null, contextRevision: 1, firstOutputAt: null,
                  timeToFirstOutputMs: null, status: index === 0 ? "failed" : "succeeded", finishReason: null, usage: normalizeUsage({}),
                }
              },
              {
                kind: "tool_executions", id: `${threadId}-tool-${index}`, threadId, data: {
                  ...timing, id: `${threadId}-tool-${index}`, streamId, turnId,
                  scope: { userId: "u" }, toolCallId: `${threadId}-tool-call-${index}`,
                  parentToolExecutionId: null, toolName: "test", arguments: {},
                  policyDecision: { decision: "allowed" }, status: index === 0 ? "failed" : "succeeded",
                  resultMessageId: null, result: null, output: null, idempotencyKey: null,
                }
              },
            );
          }
          const lease = await backend.ownership.acquire({ threadId, ownerToken: "owner", ttlMs: 60000 });
          await new CommitCoordinator(backend).commit(batch, lease);
          await backend.ownership.release(lease);
        }
        const info = (await backend.threads.get("listed"))!;
        const thread = Thread.create(harness.controller, info);
        const other = Thread.create(harness.controller, (await backend.threads.get("other"))!);
        const wrongScope = Thread.create(harness.controller, { ...info, scope: { userId: "hidden" } });
        const methods = ["listStreams", "listTurns", "listModelAttempts", "listToolExecutions"] as const;
        for (const method of methods) {
          const all = await thread[method]();
          expect(all.items).toHaveLength(3);
          expect(all.nextCursor).toBeNull();
          expect(all.items.every((record) => record.id.startsWith("listed-"))).toBe(true);
          expect(new Set(all.items.map((record) => "streamId" in record ? record.streamId : record.id)).size).toBe(3);
          if (method === "listModelAttempts" || method === "listToolExecutions")
            expect(new Set(all.items.map((record) => "turnId" in record ? record.turnId : null)).size).toBe(3);
          // The method union intersects every status type; each kind filters by its own value.
          const status = (method === "listStreams" || method === "listTurns" ? "completed" : "succeeded") as never;
          const first = await thread[method]({ status, limit: 1 });
          expect(first.items).toEqual([all.items[1]]);
          expect(first.nextCursor).not.toBeNull();
          const second = await thread[method]({ status, limit: 1, cursor: first.nextCursor! });
          expect(second.items).toEqual([all.items[2]]);
          expect(second.nextCursor).toBeNull();
          await expect(thread[method]({ status: "failed", cursor: first.nextCursor! })).rejects.toMatchObject({ code: "InvalidCursor" });
          const nextMethod = methods[(methods.indexOf(method) + 1) % methods.length]!;
          await expect(thread[nextMethod]({ status, cursor: first.nextCursor! })).rejects.toMatchObject({ code: "InvalidCursor" });
          await expect(other[method]({ status, cursor: first.nextCursor! })).rejects.toMatchObject({ code: "InvalidCursor" });
          expect((await other[method]()).items.every((record) => record.id.startsWith("other-"))).toBe(true);
          await expect(wrongScope[method]()).rejects.toMatchObject({ code: "ThreadNotFound" });
        }
        expect((await thread.getStream("listed-stream-2"))!.output).toEqual(storedOutput);
        expect((await thread.getStream("listed-stream-1"))!.output).toBeNull();
      } finally {
        await harness.dispose();
        await backend.close();
      }
    });
    it("keeps the Agent of a direct execution, and drops it from the commit on that a Session takes over", async () => {
      const backend = await factory();
      try {
        const lease = await backend.ownership.acquire({ threadId: "t1", ownerToken: "owner", ttlMs: 60000 });
        const direct = streamRecord("t1", "direct"), other = streamRecord("t1", "other");
        const owned = { ...direct.data, directAgentId: "agent-1" };
        const first = { ...initialBatch("t1"), records: [{ ...direct, data: owned } as RecordEntry, other] };
        await backend.commits.commit(first, lease);
        expect(await backend.executions.get("streams", "direct")).toEqual(owned);
        await backend.commits.commit({ ...nextBatch(first, "taken", { keep: 0, append: [], openToolCalls: false }), records: [direct] }, lease);
        expect(await backend.executions.get("streams", "direct")).toEqual(direct.data);
        const ids = (records: readonly { id: string; directAgentId?: string }[]) => Object.fromEntries(records.map(({ id, directAgentId }) => [id, directAgentId]));
        expect(ids((await backend.executions.page("streams", "t1", { limit: 10 })).items)).toEqual({ direct: undefined, other: undefined });
        expect(ids((await backend.executions.page("streams", "t1", { limit: 10, atCheckpointId: first.checkpoint.id })).items)).toEqual({ direct: "agent-1", other: undefined });
        await backend.ownership.release(lease);
      } finally { await backend.close(); }
    });
    it("stores the batch as it was when commit was called", async () => {
      const backend = await factory();
      try {
        const batch = initialBatch(), append = [human("original", "m1")];
        batch.messages = { keep: 0, append, openToolCalls: false };
        const original = structuredClone(batch);
        const lease = await backend.ownership.acquire({ threadId: "t1", ownerToken: "owner", ttlMs: 60000 });
        const committing = backend.commits.commit(batch, lease);
        batch.checkpoint.revision = 99;
        batch.checkpoint.state.metadata = { changed: true };
        append.push(human("late", "m2"));
        const receipt = await committing;
        expect(receipt).toEqual({ commitId: "commit-t1", threadId: "t1", revision: 1, checkpointId: "cp-t1" });
        expect(await backend.checkpoints.get("cp-t1")).toEqual(storedCheckpoint(original));
        expect(await backend.commits.commit(original, lease)).toEqual(receipt);
      } finally { await backend.close(); }
    });
    it("stores independent immutable JSON records without runtime objects", async () => {
      const backend = await factory();
      try {
        const data = { request: { state: "review this" }, answers: ["allow", 0.9] };
        const row = await backend.records.append({ namespace: "decisions", data, scope: { userId: "a" } });
        expect(row.id).toMatch(/^[0-9a-f]{8}-[0-9a-f-]{27}$/);
        expect(Number.isFinite(Date.parse(row.createdAt))).toBe(true);
        data.answers.push("changed");
        expect(await backend.records.get("decisions", row.id)).toEqual(row);
        expect(row.data).toEqual({ request: { state: "review this" }, answers: ["allow", 0.9] });
        expect(Object.isFrozen(row)).toBe(true);
        expect(Object.isFrozen(row.data)).toBe(true);
        expect(await backend.threads.list()).toEqual([]);
        expect(await backend.records.get("missing", row.id)).toBeNull();
        expect(await backend.records.get("decisions", "missing")).toBeNull();
      } finally { await backend.close(); }
    });
    it("rejects duplicate record identities atomically and isolates namespaces", async () => {
      const backend = await factory();
      try {
        const input = { namespace: "decisions", id: "same", data: "first", scope: { userId: "a" } };
        const results = await Promise.allSettled([
          backend.records.append(input), backend.records.append(input),
        ]);
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
        expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: { code: "RegistrationConflict" } });
        await expect(backend.records.append({ ...input, data: "overwrite", scope: { userId: "b" } })).rejects.toMatchObject({ code: "RegistrationConflict" });
        expect((await backend.records.get("decisions", "same"))?.data).toBe("first");
        await backend.records.append({ ...input, namespace: "other", data: null });
        expect((await backend.records.get("other", "same"))?.data).toBeNull();
      } finally { await backend.close(); }
    });
    it("filters independent records by typed scope and binds page cursors to their query", async () => {
      const backend = await factory();
      try {
        const scope = { 'user.$["id"]': "a", flag: true, tenant: 7 };
        for (const id of ["z", "A", "é", "a"])
          await backend.records.append({ namespace: "decisions", id, scope, data: id });
        await backend.records.append({ namespace: "decisions", id: "hidden", scope: { ...scope, flag: 1 }, data: "hidden" });
        const first = await backend.records.list({ namespace: "decisions", scope, limit: 2 });
        expect(first.items).toHaveLength(2);
        expect(first.nextCursor).not.toBeNull();
        const second = await backend.records.list({ namespace: "decisions", scope, limit: 2, cursor: first.nextCursor! });
        expect(second.items).toHaveLength(2);
        expect(second.nextCursor).toBeNull();
        const all = [...first.items, ...second.items];
        expect(new Set(all.map((row) => row.id)).size).toBe(4);
        expect(all).toEqual([...all].sort((a, b) =>
          compareOrdinal(a.createdAt, b.createdAt) || compareOrdinal(a.id, b.id)));
        expect(await backend.records.get("decisions", "z", { scope })).not.toBeNull();
        expect(await backend.records.get("decisions", "z", { scope: { tenant: "7" } })).toBeNull();
        await expect(backend.records.list({ namespace: "other", scope, cursor: first.nextCursor! })).rejects.toMatchObject({ code: "InvalidCursor" });
        await expect(backend.records.list({ namespace: "decisions", scope: { tenant: 7 }, cursor: first.nextCursor! })).rejects.toMatchObject({ code: "InvalidCursor" });
        await expect(backend.records.list({ namespace: "decisions", limit: 0 })).rejects.toMatchObject({ code: "InvalidConfiguration" });
        await expect(backend.records.list({ namespace: "decisions", limit: 201 })).rejects.toMatchObject({ code: "InvalidConfiguration" });
      } finally { await backend.close(); }
    });
    it("keeps independent records outside checkpoint state and thread purge", async () => {
      const backend = await factory();
      try {
        const thread = await new ThreadService(backend).create({ scope: { userId: "a" } });
        const record = await backend.records.append({ namespace: "audit", data: { threadId: thread.id } });
        const checkpoint = (await backend.checkpoints.get(thread.currentCheckpointId))!;
        expect(checkpoint.state.messages).toEqual([]);
        expect(checkpoint.state.pluginStates).toEqual([]);
        await new ThreadService(backend).delete(thread.id);
        await backend.threads.purge(thread.id);
        expect(await backend.records.get("audit", record.id)).toEqual(record);
      } finally { await backend.close(); }
    });
    it("reads records the same through the typed facade and the raw port", async () => {
      const backend = await factory();
      try {
        const records = createRecords(backend.records);
        records.define(DECISION_RECORD);
        const typed = await records.append(DECISION_RECORD, { id: "typed", scope: { userId: "a" }, data: { answer: "allow" } });
        expect(await backend.records.get("decisions", "typed")).toEqual(typed);
        const raw = await backend.records.append({ namespace: "decisions", id: "raw", scope: { userId: "a" }, data: { answer: "deny", score: 0.5 } });
        expect(await records.get(DECISION_RECORD, "raw")).toEqual(raw);
        expect((await records.list(DECISION_RECORD, { scope: { userId: "a" } })).items).toEqual(
          (await backend.records.list({ namespace: "decisions", scope: { userId: "a" } })).items,
        );
      } finally { await backend.close(); }
    });
    it("validates standalone record identities, JSON and scope before writing", async () => {
      const backend = await factory();
      try {
        await expect(backend.records.append({ namespace: "", data: {} })).rejects.toMatchObject({ code: "InvalidConfiguration" });
        await expect(backend.records.append({ namespace: "decisions", id: "", data: {} })).rejects.toMatchObject({ code: "InvalidConfiguration" });
        await expect(backend.records.append({ namespace: "decisions", data: Number.NaN })).rejects.toMatchObject({
          code: "InvalidData", details: { target: "record", namespace: "decisions", issues: ["value: expected JSON data"] },
        });
        await expect(backend.records.append({ namespace: "decisions", data: { text: "a\u0000b" } })).rejects.toMatchObject({
          code: "InvalidData", details: { target: "record", namespace: "decisions", issues: ["value: expected text without U+0000 or lone surrogates"] },
        });
        await expect(backend.records.append({ namespace: "decisions", data: {}, scope: { invalid: Number.POSITIVE_INFINITY } })).rejects.toMatchObject({ code: "InvalidConfiguration" });
        await expect(backend.records.get("", "id")).rejects.toMatchObject({ code: "InvalidConfiguration" });
        await expect(backend.records.list({ namespace: "" })).rejects.toMatchObject({ code: "InvalidConfiguration" });
        await expect(backend.records.list({ namespace: "decisions", cursor: "%invalid" })).rejects.toMatchObject({ code: "InvalidCursor" });
        expect((await backend.records.list({ namespace: "decisions" })).items).toEqual([]);
      } finally { await backend.close(); }
    });
    it("round-trips tool-result interruptions and suspended/resuming execution records", async () => {
      const backend = await factory();
      try {
        const records: RecordEntry[] = [];
        const batch = { ...initialBatch(), records };
        const lease = await backend.ownership.acquire({
          threadId: batch.threadId,
          ownerToken: "owner",
          ttlMs: 60000,
        });
        for (const status of ["suspended", "resuming"] as const) {
          batch.records.push({
            kind: "tool_executions",
            id: status,
            threadId: batch.threadId,
            data: {
              id: status,
              turnId: "turn",
              streamId: "stream",
              scope: {},
              toolCallId: status,
              parentToolExecutionId: null,
              toolName: "ask",
              arguments: {},
              policyDecision: { decision: "allowed" },
              status,
              startedAt: batch.checkpoint.createdAt,
              endedAt: null,
              durationMs: null,
              resultMessageId: null,
              result: null,
              output: null,
              error: null,
              idempotencyKey: null,
              ...(status === "resuming"
                ? { resume: { interruptId: "question", value: "answer" } }
                : {}),
            },
          });
        }
        batch.records.push({
          kind: "interrupts",
          id: "question",
          threadId: batch.threadId,
          data: {
            kind: "tool-result",
            id: "question",
            threadId: batch.threadId,
            streamId: "stream",
            checkpointId: batch.checkpoint.id,
            definitionId: "ask",
            definitionVersion: 1,
            pluginId: "tools",
            payload: { question: "Choose" },
            responseJsonSchema: { type: "string" },
            actionRef: {
              toolExecutionId: "suspended",
              toolName: "ask",
              argumentsDigest: "{}",
            },
            status: "pending",
            response: null,
            resolvedDecision: null,
            createdAt: batch.checkpoint.createdAt,
            resolvedAt: null,
            revision: 1,
          },
        });
        await new CommitCoordinator(backend).commit(batch, lease);
        for (const record of batch.records) {
          expect(
            await backend.executions.get(record.kind, record.id, {
              threadId: batch.threadId,
            }),
          ).toEqual(record.data);
        }
      } finally {
        await backend.close();
      }
    });
    it("rejects checkpoint identity reuse and leaves the other thread unwritten", async () => {
      const backend = await factory();
      try {
        const original = initialBatch();
        const lease = await backend.ownership.acquire({
          threadId: original.threadId,
          ownerToken: "owner",
          ttlMs: 60000,
        });
        await new CommitCoordinator(backend).commit(original, lease);
        const conflicting = initialBatch("other");
        conflicting.checkpoint.id = original.checkpoint.id;
        const other = await backend.ownership.acquire({
          threadId: conflicting.threadId,
          ownerToken: "other",
          ttlMs: 60000,
        });
        await expect(
          new CommitCoordinator(backend).commit(conflicting, other),
        ).rejects.toMatchObject({ code: "CommitConflict" });
        expect(await backend.threads.get(conflicting.threadId)).toBeNull();
        expect(await backend.checkpoints.get(original.checkpoint.id)).toEqual(
          storedCheckpoint(original),
        );
      } finally {
        await backend.close();
      }
    });
    it("returns the first receipt for the same commit and rejects its commitId with any other content", async () => {
      const backend = await factory();
      try {
        const batch = initialBatch();
        const lease = await backend.ownership.acquire({ threadId: "t1", ownerToken: "owner", ttlMs: 60000 });
        const receipt = await backend.commits.commit(batch, lease);
        expect(await backend.commits.lookupCommit(batch.commitId)).toEqual(receipt);
        expect(await backend.commits.commit(batch, lease)).toEqual(receipt);
        const other = await backend.ownership.acquire({ threadId: "other", ownerToken: "owner", ttlMs: 60000 });
        const next = nextBatch(batch, "next", { keep: 0, append: [], openToolCalls: false });
        const reused = [
          { ...batch, checkpoint: { ...batch.checkpoint, cause: "Terminal" as const } },
          { ...batch, messages: { keep: 0, append: [human("new", "m1")], openToolCalls: false } },
          { ...next, commitId: batch.commitId },
        ];
        for (const changed of reused)
          for (const commits of [backend.commits, new CommitCoordinator(backend)])
            await expect(commits.commit(changed, lease)).rejects.toMatchObject({ code: "CommitConflict" });
        await expect(backend.commits.commit({ ...initialBatch("other"), commitId: batch.commitId }, other))
          .rejects.toMatchObject({ code: "CommitConflict" });
        expect(await backend.threads.get("other")).toBeNull();
        expect((await backend.threads.get("t1"))!.revision).toBe(1);
        // The receipt outlives the revision and the lease it was written under.
        await backend.commits.commit(next, lease);
        await backend.ownership.release(lease);
        expect(await backend.commits.commit(batch, lease)).toEqual(receipt);
        expect((await backend.threads.get("t1"))!.revision).toBe(2);
      } finally { await backend.close(); }
    });
    it("writes nothing when a commit is refused", async () => {
      const backend = await factory();
      try {
        const lease = await backend.ownership.acquire({ threadId: "t1", ownerToken: "owner", ttlMs: 60000 });
        const valid = initialBatch();
        valid.messages = { keep: 0, append: [human("ask", "m1")], openToolCalls: false };
        valid.records = [streamRecord("t1", "s1")];
        const execution = positionOf("missing");
        const refused: [CommitBatch, string][] = [
          [{ ...valid, checkpoint: { ...valid.checkpoint, execution } }, "CommitConflict"],
          [{ ...valid, checkpoint: { ...valid.checkpoint, execution: { ...execution, streamId: "s1", pendingInterruptId: "missing" } } }, "CommitConflict"],
          [{ ...valid, checkpoint: { ...valid.checkpoint, parentCheckpointId: "missing" } }, "CommitConflict"],
          [{ ...valid, expectedRevision: 1, checkpoint: { ...valid.checkpoint, revision: 2 } }, "CommitConflict"],
          [{ ...valid, messages: { ...valid.messages, keep: 1 } }, "CommitConflict"],
          [{ ...valid, lineage: { parentThreadId: "missing", sourceCheckpointId: "missing" } }, "ThreadNotFound"],
        ];
        for (const [batch, code] of refused) {
          await expect(backend.commits.commit(batch, lease)).rejects.toMatchObject({ code });
          expect(await backend.commits.lookupCommit(batch.commitId)).toBeNull();
          expect(await backend.threads.get("t1", { includeDeleted: true })).toBeNull();
          expect(await backend.checkpoints.get("cp-t1")).toBeNull();
          expect(await backend.checkpoints.list("t1")).toEqual([]);
          expect(await backend.executions.get("streams", "s1", { threadId: "t1" })).toBeNull();
        }
        // A refused commitId is not used up, and no message or record is left in the way.
        await expect(backend.commits.commit(valid, lease)).resolves.toMatchObject({ revision: 1 });
        expect(await backend.checkpoints.get("cp-t1")).toEqual(storedCheckpoint(valid));
      } finally { await backend.close(); }
    });
    it("leaves the history and records of a Thread as they were when a commit on it is refused", async () => {
      const backend = await factory();
      try {
        const lease = await backend.ownership.acquire({ threadId: "t1", ownerToken: "owner", ttlMs: 60000 });
        const first = {
          ...initialBatch(), records: [streamRecord("t1", "s1")],
          messages: { keep: 0, append: ["m1", "m2", "m3"].map((id) => human("text " + id, id)), openToolCalls: false },
        };
        await backend.commits.commit(first, lease);
        const before = await readThread(backend);
        const next = nextBatch(first, "next", { keep: 1, append: [human("new", "m4")], openToolCalls: false });
        next.records = [streamRecord("t1", "s1", "completed"), streamRecord("t1", "s2")];
        const refused = { ...next, checkpoint: { ...next.checkpoint, execution: positionOf("missing") } };
        await expect(backend.commits.commit(refused, lease)).rejects.toMatchObject({ code: "CommitConflict" });
        expect(await readThread(backend)).toEqual(before);
        await backend.commits.commit(next, lease);
        expect((await readThread(backend)).checkpoints.map((cp) => cp.state.messages.map((message) => message.id)))
          .toEqual([["m1", "m2", "m3"], ["m1", "m4"]]);
      } finally { await backend.close(); }
    });
    it("leaves a Session's selection as it was when deleting its Thread is refused", async () => {
      const backend = await factory();
      try {
        const lease = await backend.ownership.acquire({ threadId: "t1", ownerToken: "owner", ttlMs: 60000 });
        const first = initialBatch(), { createdAt } = first.checkpoint;
        await backend.commits.commit(first, lease);
        await backend.sessions.compareAndSet({
          id: "s1", agentId: SESSION_AGENT, scope: { userId: "u" }, metadata: {}, selectedThreadId: "t1",
          selectedModel: { ref: { providerId: "test", modelId: "test" } }, revision: 1, createdAt, updatedAt: createdAt,
        }, 0);
        const before = await readThread(backend);
        expect(before.sessions).toMatchObject([{ selectedThreadId: "t1" }]);
        const deleted = { ...nextBatch(first, "deleted", { keep: 0, append: [], openToolCalls: false }), deleteThread: true };
        const { checkpoint } = deleted;
        for (const change of [
          { checkpoint: { ...checkpoint, parentCheckpointId: "missing" } },
          { checkpoint: { ...checkpoint, execution: positionOf("missing") } },
          { messages: { keep: 1, append: [], openToolCalls: false } },
        ]) {
          await expect(backend.commits.commit({ ...deleted, ...change }, lease)).rejects.toMatchObject({ code: "CommitConflict" });
          expect(await readThread(backend)).toEqual(before);
        }
        await backend.commits.commit(deleted, lease);
        expect((await readThread(backend)).sessions).toMatchObject([{ selectedThreadId: null, revision: 2 }]);
      } finally { await backend.close(); }
    });
    it("gives one receipt to the same commit sent twice at once", async () => {
      const backend = await factory();
      try {
        const lease = await backend.ownership.acquire({ threadId: "t1", ownerToken: "owner", ttlMs: 60000 });
        const first = { ...initialBatch(), messages: { keep: 0, append: [human("ask", "m1")], openToolCalls: false } };
        const next = nextBatch(first, "next", { keep: 1, append: [human("more", "m2")], openToolCalls: false });
        for (const batch of [first, next]) {
          const [one, two] = await Promise.all([backend.commits.commit(batch, lease), backend.commits.commit(batch, lease)]);
          expect(one).toMatchObject({ commitId: batch.commitId, revision: batch.checkpoint.revision });
          expect(two).toEqual(one);
        }
        expect((await backend.checkpoints.list("t1")).map((cp) => cp.state.messages.length)).toEqual([1, 2]);
      } finally { await backend.close(); }
    });
    it("tells a reused commitId by any field of the batch", async () => {
      const backend = await factory();
      try {
        const lease = await backend.ownership.acquire({ threadId: "t1", ownerToken: "owner", ttlMs: 60000 });
        const first = { ...initialBatch(), messages: { keep: 0, append: [human("ask", "m1")], openToolCalls: false } };
        await backend.commits.commit(first, lease);
        const batch = nextBatch(first, "next", { keep: 1, append: [], openToolCalls: false });
        batch.records = [streamRecord("t1", "s1")];
        const receipt = await backend.commits.commit(batch, lease);
        const before = await readThread(backend);
        const { checkpoint } = batch, { state } = checkpoint;
        const pluginState: PluginStateSnapshot = { ownerType: "thread", ownerId: "t1", pluginId: "p", namespace: "n", version: 1, revision: 1, data: null };
        const changes: Record<string, Partial<CommitBatch>> = {
          "no records": { records: [] },
          "record data": { records: [streamRecord("t1", "s1", "completed")] },
          lineage: { lineage: { parentThreadId: "t1", sourceCheckpointId: "cp-t1" } },
          agentId: { agentId: "other" },
          deleteThread: { deleteThread: true },
          keep: { messages: { keep: 0, append: [], openToolCalls: false } },
          append: { messages: { keep: 1, append: [human("new", "m2")], openToolCalls: false } },
          openToolCalls: { messages: { ...batch.messages, openToolCalls: true } },
          "checkpoint id": { checkpoint: { ...checkpoint, id: "cp-other" } },
          parent: { checkpoint: { ...checkpoint, parentCheckpointId: "cp-other" } },
          createdAt: { checkpoint: { ...checkpoint, createdAt: "2026-10-15T00:00:01.000Z" } },
          cause: { checkpoint: { ...checkpoint, cause: "Terminal" } },
          execution: { checkpoint: { ...checkpoint, execution: positionOf("s1") } },
          scope: { checkpoint: { ...checkpoint, state: { ...state, scope: { userId: "other" } } } },
          metadata: { checkpoint: { ...checkpoint, state: { ...state, metadata: { title: "new" } } } },
          instructions: { checkpoint: { ...checkpoint, state: { ...state, instructions: { sections: [] } } } },
          pluginStates: { checkpoint: { ...checkpoint, state: { ...state, pluginStates: [pluginState] } } },
        };
        for (const [field, change] of Object.entries(changes))
          await expect(backend.commits.commit({ ...batch, ...change }, lease), field).rejects.toMatchObject({ code: "CommitConflict" });
        expect(await backend.commits.commit(batch, lease)).toEqual(receipt);
        expect(await readThread(backend)).toEqual(before);
      } finally { await backend.close(); }
    });
    it("refuses an unknown kind of execution record, written or read", async () => {
      const backend = await factory();
      try {
        const lease = await backend.ownership.acquire({ threadId: "t1", ownerToken: "owner", ttlMs: 60000 });
        const first = initialBatch(), kind = "unknown" as "streams", refused = { code: "InvalidConfiguration" };
        await backend.commits.commit(first, lease);
        const before = await readThread(backend);
        const batch = nextBatch(first, "next", { keep: 0, append: [], openToolCalls: false });
        batch.records = [{ ...streamRecord("t1", "s1"), kind } as RecordEntry];
        await expect(backend.commits.commit(batch, lease)).rejects.toMatchObject(refused);
        expect(await readThread(backend)).toEqual(before);
        await expect(backend.executions.get(kind, "s1", { threadId: "t1" })).rejects.toMatchObject(refused);
        await expect(backend.executions.listRecords(kind, "t1")).rejects.toMatchObject(refused);
        await expect(backend.executions.page(kind, "t1", {})).rejects.toMatchObject(refused);
      } finally { await backend.close(); }
    });
    it("fences an older lease of the same owner token", async () => {
      const backend = await factory();
      try {
        const request = { threadId: "t1", ownerToken: "same-owner", ttlMs: 60000 };
        const old = await backend.ownership.acquire(request);
        await backend.ownership.release(old);
        const current = await backend.ownership.acquire(request);
        await expect(backend.commits.commit(initialBatch(), old)).rejects.toMatchObject({ code: "OwnershipLost" });
        expect(await backend.threads.get("t1")).toBeNull();
        await expect(backend.commits.commit(initialBatch(), current)).resolves.toMatchObject({ revision: 1 });
      } finally { await backend.close(); }
    });
    it("goes by the stored expiry of a lease, not by the one in the argument", async () => {
      const backend = await factory();
      try {
        // Long enough to renew over a slow connection before it expires.
        const ttlMs = 1000;
        const renewed = await backend.ownership.acquire({ threadId: "renewed", ownerToken: "owner", ttlMs });
        await backend.ownership.renew(renewed, 60000);
        const expired = await backend.ownership.acquire({ threadId: "expired", ownerToken: "owner", ttlMs });
        await new Promise((resolve) => setTimeout(resolve, ttlMs + 300));
        await expect(backend.commits.commit(initialBatch("renewed"), renewed)).resolves.toMatchObject({ revision: 1 });
        const edited = { ...expired, expiresAt: new Date(Date.parse(expired.expiresAt) + 3_600_000).toISOString() };
        await expect(backend.commits.commit(initialBatch("expired"), edited)).rejects.toMatchObject({ code: "OwnershipLost" });
        expect(await backend.threads.get("expired")).toBeNull();
      } finally { await backend.close(); }
    });
    it("refuses a commit that follows the last revision of a soft-deleted Thread", async () => {
      const backend = await factory();
      try {
        const lease = await backend.ownership.acquire({ threadId: "t1", ownerToken: "owner", ttlMs: 60000 });
        const first = initialBatch(), deleted = nextBatch(first, "deleted", { keep: 0, append: [], openToolCalls: false });
        await backend.commits.commit(first, lease);
        await backend.commits.commit({ ...deleted, deleteThread: true }, lease);
        const before = await readThread(backend);
        expect(before.thread).toMatchObject({ deleted: true, revision: 2 });
        await expect(backend.commits.commit(nextBatch(deleted, "after", { keep: 0, append: [], openToolCalls: false }), lease))
          .rejects.toMatchObject({ code: "CommitConflict" });
        expect(await readThread(backend)).toEqual(before);
      } finally { await backend.close(); }
    });
    it("refuses a fork whose source checkpoint belongs to another Thread or whose parent is deleted", async () => {
      const backend = await factory();
      try {
        const acquire = (threadId: string) => backend.ownership.acquire({ threadId, ownerToken: "owner", ttlMs: 60000 });
        const parent = initialBatch("parent"), parentLease = await acquire("parent"), lease = await acquire("child");
        await backend.commits.commit(parent, parentLease);
        await backend.commits.commit(initialBatch("stranger"), await acquire("stranger"));
        const fork = (sourceCheckpointId: string): CommitBatch =>
          ({ ...initialBatch("child"), lineage: { parentThreadId: "parent", sourceCheckpointId } });
        await expect(backend.commits.commit(fork("cp-stranger"), lease)).rejects.toMatchObject({ code: "ThreadNotFound" });
        expect(await backend.threads.get("child")).toBeNull();
        await backend.commits.commit({ ...nextBatch(parent, "deleted", { keep: 0, append: [], openToolCalls: false }), deleteThread: true }, parentLease);
        await expect(backend.commits.commit(fork("cp-parent"), lease)).rejects.toMatchObject({ code: "ThreadNotFound" });
        expect(await backend.threads.get("child")).toBeNull();
      } finally { await backend.close(); }
    });
    it("validates a batch sent straight to the backend like one from the coordinator", async () => {
      const backend = await factory();
      try {
        const lease = await backend.ownership.acquire({ threadId: "t1", ownerToken: "owner", ttlMs: 60000 });
        const batch = initialBatch(), { checkpoint } = batch;
        const stream = streamRecord("t1", "s1");
        const invalid: [Partial<CommitBatch>, object][] = [
          [{ messages: { keep: 0, append: [human("a\u0000b", "m1")], openToolCalls: false } }, { code: "InvalidMessage" }],
          [{ messages: { keep: 0, append: [human("one", "m1"), human("two", "m1")], openToolCalls: false } }, { code: "InvalidMessage" }],
          [{ messages: { keep: 0, append: [] } as never }, { code: "CommitConflict" }],
          [{ checkpoint: { ...checkpoint, state: { ...checkpoint.state, metadata: { note: "\uD800" } } } }, { code: "InvalidData", details: { target: "metadata" } }],
          [{ records: [stream, stream] }, { code: "InvalidData", details: { target: "record" } }],
        ];
        for (const [change, error] of invalid)
          for (const commits of [backend.commits, new CommitCoordinator(backend)])
            await expect(commits.commit({ ...batch, ...change }, lease)).rejects.toMatchObject(error);
        expect(await backend.threads.get("t1")).toBeNull();
        expect(await backend.commits.lookupCommit(batch.commitId)).toBeNull();
      } finally { await backend.close(); }
    });
    it("stores only the change of the history and reads every revision back in full", async () => {
      const backend = await factory();
      try {
        const lease = await backend.ownership.acquire({ threadId: "t1", ownerToken: "owner", ttlMs: 60000 });
        const [m1, m2, m3, m4] = ["m1", "m2", "m3", "m4"].map((id) => human("text " + id, id)) as [MessageData, MessageData, MessageData, MessageData];
        const first = { ...initialBatch(), messages: { keep: 0, append: [m1, m2], openToolCalls: false } };
        const appended = nextBatch(first, "appended", { keep: 2, append: [m3], openToolCalls: false });
        const unchanged = nextBatch(appended, "unchanged", { keep: 3, append: [], openToolCalls: false });
        const replaced = nextBatch(unchanged, "replaced", { keep: 1, append: [m4], openToolCalls: false });
        const cut = nextBatch(replaced, "cut", { keep: 1, append: [], openToolCalls: false });
        // Positions and message ids that an earlier revision used are free again.
        const again = nextBatch(cut, "again", { keep: 1, append: [m2, m3], openToolCalls: false });
        const cleared = nextBatch(again, "cleared", { keep: 0, append: [], openToolCalls: false });
        const expected: [CommitBatch, MessageData[]][] = [
          [first, [m1, m2]], [appended, [m1, m2, m3]], [unchanged, [m1, m2, m3]], [replaced, [m1, m4]],
          [cut, [m1]], [again, [m1, m2, m3]], [cleared, []],
        ];
        let count = 0;
        for (const [batch, messages] of expected) {
          const above = nextBatch(batch, "above", { keep: messages.length + 1, append: [], openToolCalls: false });
          await backend.commits.commit(batch, lease);
          await expect(backend.commits.commit(above, lease)).rejects.toMatchObject({ code: "CommitConflict" });
          count++;
          for (const [earlier, history] of expected.slice(0, count)) {
            expect((await backend.checkpoints.get(earlier.checkpoint.id))!.state.messages).toEqual(history);
            expect((await backend.checkpoints.history("t1", { atCheckpointId: earlier.checkpoint.id })).items).toEqual(history);
          }
        }
        expect((await backend.checkpoints.list("t1")).map((cp) => cp.state.messages)).toEqual(expected.map(([, history]) => history));
      } finally { await backend.close(); }
    });
    it("lists which checkpoints can be forked as the history grows and is cut", async () => {
      const backend = await factory();
      try {
        const lease = await backend.ownership.acquire({ threadId: "t1", ownerToken: "owner", ttlMs: 60000 });
        const ask = human("ask", "m1");
        const calls = MessageCodec.encode(new AssistantMessage(["one", "two"].map((toolCallId) =>
          ({ type: "tool-call" as const, toolName: "lookup", toolCallId, arguments: {} })), { id: "m2" }));
        const result = (toolCallId: string) => MessageCodec.encode(new ToolMessage("found", { id: "m-" + toolCallId, toolCallId }));
        // A batch does not hold the kept messages, so it says itself whether a tool call is open after it.
        const changes: CommitBatch["messages"][] = [
          { keep: 0, append: [ask, calls], openToolCalls: true },
          { keep: 2, append: [result("one")], openToolCalls: true },
          { keep: 3, append: [], openToolCalls: true },
          { keep: 3, append: [result("two")], openToolCalls: false },
          { keep: 3, append: [], openToolCalls: true },
          { keep: 1, append: [], openToolCalls: false },
          { keep: 1, append: [calls, result("two"), result("one")], openToolCalls: false },
          { keep: 2, append: [result("one")], openToolCalls: true },
          { keep: 0, append: [ask], openToolCalls: false },
        ];
        let batch: CommitBatch | undefined;
        for (const [index, messages] of changes.entries()) {
          batch = batch ? nextBatch(batch, String(index), messages) : { ...initialBatch(), messages };
          await backend.commits.commit(batch, lease);
        }
        const { items } = await backend.checkpoints.page("t1", {});
        expect(items.toSorted((a, b) => a.revision - b.revision).map(({ forkable, unsafeReason }) => ({ forkable, unsafeReason })))
          .toEqual(changes.map(({ openToolCalls }) => ({ forkable: !openToolCalls, unsafeReason: openToolCalls ? "UnresolvedToolCalls" : null })));
      } finally { await backend.close(); }
    });
    it("preserves fencing counters through purge and cannot revive an old same-owner lease", async () => {
      const backend = await factory();
      try {
        const batch = initialBatch(),
          ownerToken = "same-owner";
        const old = await backend.ownership.acquire({
          threadId: batch.threadId,
          ownerToken,
          ttlMs: 60000,
        });
        await new CommitCoordinator(backend).commit(batch, old);
        await backend.ownership.release(old);
        await new ThreadService(backend).delete(batch.threadId);
        const beforePurge = await backend.ownership.acquire({
          threadId: batch.threadId,
          ownerToken,
          ttlMs: 60000,
        });
        await backend.ownership.release(beforePurge);
        await backend.threads.purge(batch.threadId);
        const current = await backend.ownership.acquire({
          threadId: batch.threadId,
          ownerToken,
          ttlMs: 60000,
        });
        expect(current.fencingToken).toBeGreaterThan(beforePurge.fencingToken);
        await expect(backend.ownership.renew(old, 60000)).rejects.toMatchObject(
          { code: "OwnershipLost" },
        );
        await backend.ownership.release(old);
        await expect(
          backend.ownership.renew(current, 60000),
        ).resolves.toMatchObject({ fencingToken: current.fencingToken });
      } finally {
        await backend.close();
      }
    });
    it("rejects a commit using another thread's valid lease", async () => {
      const backend = await factory();
      try {
        const a = await backend.ownership.acquire({
          threadId: "a",
          ownerToken: "a",
          ttlMs: 60000,
        });
        const b = await backend.ownership.acquire({
          threadId: "b",
          ownerToken: "b",
          ttlMs: 60000,
        });
        const batch = initialBatch("b");
        await expect(
          backend.commits.commit(batch, a),
        ).rejects.toMatchObject({ code: "OwnershipLost" });
        expect(await backend.threads.get("b")).toBeNull();
        await expect(
          new CommitCoordinator(backend).commit(batch, a),
        ).rejects.toMatchObject({ code: "OwnershipLost" });
        expect(
          (await new CommitCoordinator(backend).commit(batch, b)).threadId,
        ).toBe("b");
      } finally {
        await backend.close();
      }
    });
    it("writes one immutable revision idempotently through the coordinator", async () => {
      const backend = await factory();
      try {
        const batch = initialBatch();
        const lease = await backend.ownership.acquire({
          threadId: "t1",
          ownerToken: "owner",
          ttlMs: 60000,
        });
        const coordinator = new CommitCoordinator(backend);
        const receipt = await coordinator.commit(batch, lease);
        expect(receipt.revision).toBe(1);
        expect(await coordinator.commit(batch, lease)).toEqual(receipt);
        expect(await backend.threads.get("t1")).toMatchObject({
          id: "t1",
          revision: 1,
          currentCheckpointId: "cp-t1",
        });
        await expect(
          coordinator.commit(
            {
              ...batch,
              checkpoint: { ...batch.checkpoint, cause: "Terminal" },
            },
            lease,
          ),
        ).rejects.toMatchObject({ code: "CommitConflict" });
      } finally {
        await backend.close();
      }
    });
    it("rejects concurrent ownership and stale fencing tokens", async () => {
      const backend = await factory();
      try {
        const old = await backend.ownership.acquire({
          threadId: "t1",
          ownerToken: "same-logical-controller/processA",
          ttlMs: 60000,
        });
        await expect(
          backend.ownership.acquire({
            threadId: "t1",
            ownerToken: "same-logical-controller/processB",
            ttlMs: 60000,
          }),
        ).rejects.toMatchObject({ code: "OwnerActive" });
        await backend.ownership.release(old);
        const next = await backend.ownership.acquire({
          threadId: "t1",
          ownerToken: "processB",
          ttlMs: 60000,
        });
        expect(next.fencingToken).toBeGreaterThan(old.fencingToken);
        await expect(
          backend.commits.commit(initialBatch(), old),
        ).rejects.toMatchObject({ code: "OwnershipLost" });
        expect(await backend.threads.get("t1")).toBeNull();
      } finally {
        await backend.close();
      }
    });
    it("rejects U+0000 in messages and records with typed errors on every backend", async () => {
      const backend = await factory();
      try {
        const lease = await backend.ownership.acquire({ threadId: "t1", ownerToken: "owner", ttlMs: 60000 });
        const message = initialBatch();
        message.messages = { keep: 0, append: [human("a\u0000b", "m")], openToolCalls: false };
        await expect(new CommitCoordinator(backend).commit(message, lease)).rejects.toMatchObject({ code: "InvalidMessage" });
        const metadata = initialBatch();
        metadata.checkpoint.state.metadata = { "k\u0000": "v" };
        await expect(new CommitCoordinator(backend).commit(metadata, lease)).rejects.toMatchObject({ code: "InvalidData" });
        expect(await backend.threads.get("t1")).toBeNull();
        const literal = initialBatch();
        literal.messages = { keep: 0, append: [human("\\u0000", "m")], openToolCalls: false };
        await new CommitCoordinator(backend).commit(literal, lease);
        expect((await backend.checkpoints.get("cp-t1"))!.state.messages[0]!.content).toEqual([{ type: "text", text: "\\u0000" }]);
      } finally {
        await backend.close();
      }
    });
    it.each(["a\u0000b", "a\ud800b"])("finds nothing under the id or scope %j, and stores it or refuses it as InvalidData", async (id) => {
      const backend = await factory();
      try {
        await new CommitCoordinator(backend).commit(initialBatch(), await backend.ownership.acquire({ threadId: "t1", ownerToken: "owner", ttlMs: 60000 }));
        const none = { items: [], nextCursor: null };
        expect(await backend.threads.get(id)).toBeNull();
        for (const scope of [{ userId: id }, { [id]: "u" }] as Record<string, string>[]) {
          const query = { scope };
          expect(await backend.threads.list(query)).toEqual([]);
          expect(await backend.threads.page(query)).toEqual(none);
          await expect(backend.checkpoints.history("t1", {}, query)).rejects.toMatchObject({ code: "ThreadNotFound" });
        }
        await expect(backend.threads.purge(id)).rejects.toMatchObject({ code: "ThreadNotFound" });
        expect(await backend.checkpoints.get(id)).toBeNull();
        expect(await backend.checkpoints.list(id)).toEqual([]);
        expect(await backend.checkpoints.page(id, {})).toEqual(none);
        await expect(backend.checkpoints.history(id, {})).rejects.toMatchObject({ code: "ThreadNotFound" });
        await expect(backend.checkpoints.history("t1", { atCheckpointId: id })).rejects.toMatchObject({ code: "CheckpointNotFound" });
        expect(await backend.executions.listStreams({ agentId: id })).toEqual(none);
        expect(await backend.executions.listRecords("streams", id)).toEqual([]);
        expect(await backend.executions.listRecords("streams", "t1", { atCheckpointId: id })).toEqual([]);
        for (const query of [undefined, { threadId: "t1" }, { threadId: id }, { atCheckpointId: id }])
          expect(await backend.executions.get("streams", id, query)).toBeNull();
        await expect(backend.executions.page("streams", id, {})).rejects.toMatchObject({ code: "CheckpointNotFound" });
        expect(await backend.executions.page("turns", "t1", { streamId: id })).toEqual(none);
        expect(await backend.sessions.get(id)).toBeNull();
        expect(await backend.commits.lookupCommit(id)).toBeNull();
        expect(await backend.records.get(id, "r")).toBeNull();
        expect(await backend.records.get("notes", id)).toBeNull();
        expect(await backend.records.list({ namespace: id })).toEqual(none);
        const lease = { threadId: id, ownerToken: id, fencingToken: 1, expiresAt: new Date().toISOString() };
        await expect(backend.ownership.renew(lease, 1000)).rejects.toMatchObject({ code: "OwnershipLost" });
        await backend.ownership.release(lease);
        for (const write of [
          () => backend.ownership.acquire({ threadId: id, ownerToken: "owner", ttlMs: 1000 }),
          () => backend.records.append({ namespace: "notes", id, data: 1 }),
        ]) await write().catch((error: unknown) => expect(error).toMatchObject({ code: "InvalidData" }));
      } finally { await backend.close(); }
    });
    it("rejects lone surrogates like U+0000 in every kind of stored data before the backend stores it", async () => {
      const backend = await factory();
      const harness = await MockRuntime.create({ backend });
      try {
        const lease = await backend.ownership.acquire({ threadId: "t1", ownerToken: "owner", ttlMs: 60000 });
        const message = initialBatch();
        message.messages = { keep: 0, append: [human("a\uD800b", "m")], openToolCalls: false };
        await expect(new CommitCoordinator(backend).commit(message, lease)).rejects.toMatchObject({ code: "InvalidMessage" });
        for (const text of ["\uDC00", "\u0000"]) {
          const metadata = initialBatch();
          metadata.checkpoint.state.metadata = { note: text };
          await expect(new CommitCoordinator(backend).commit(metadata, lease)).rejects.toMatchObject({ code: "InvalidData" });
          await expect(backend.records.append({ namespace: "notes", data: { [`k${text}`]: 1 } })).rejects.toMatchObject({ code: "InvalidData" });
          await expect(backend.records.append({ namespace: "notes", scope: { userId: text }, data: 1 })).rejects.toMatchObject({ code: "InvalidData" });
          await expect(harness.controller.createSession({ scope: { userId: text } })).rejects.toMatchObject({ code: "InvalidData" });
          await expect(harness.controller.createSession({ metadata: { note: text } })).rejects.toMatchObject({ code: "InvalidData" });
          const owned = new PluginStateAccess([NOTES_STATE], { type: "thread", id: "t1" }, [], undefined, undefined, backend.ownedState)
            .owned({ type: "session", id: "s1" });
          await expect(owned.update(NOTES_STATE, 0, text)).rejects.toMatchObject({ code: "InvalidData" });
          expect((await owned.read(NOTES_STATE)).revision).toBe(0);
        }
        expect(await backend.threads.get("t1")).toBeNull();
        const paired = initialBatch();
        paired.checkpoint.state.metadata = { note: "😀" };
        await new CommitCoordinator(backend).commit(paired, lease);
        expect((await backend.threads.get("t1"))!.metadata).toEqual({ note: "😀" });
      } finally {
        await harness.dispose();
        await backend.close();
      }
    });
    it("lets a commitId that lost its revision be used again", async () => {
      const backend = await factory();
      try {
        const lease = await backend.ownership.acquire({ threadId: "t1", ownerToken: "owner", ttlMs: 60000 });
        const loser = { ...initialBatch(), commitId: "loser" };
        loser.checkpoint = { ...loser.checkpoint, id: "cp-loser" };
        await backend.commits.commit(initialBatch(), lease);
        await expect(backend.commits.commit(loser, lease)).rejects.toMatchObject({ code: "CommitConflict" });
        const reused = { ...loser, expectedRevision: 1 };
        reused.checkpoint = { ...loser.checkpoint, parentCheckpointId: "cp-t1", revision: 2 };
        await expect(new CommitCoordinator(backend).commit(reused, lease)).resolves.toMatchObject({ revision: 2 });
      } finally {
        await backend.close();
      }
    });
    it("writes one of two different commits racing on the same expected revision", async () => {
      const backend = await factory();
      try {
        const lease = await backend.ownership.acquire({ threadId: "t1", ownerToken: "owner", ttlMs: 60000 });
        const history = ["m1", "m2", "m3"].map((id) => human("text " + id, id));
        const first = { ...initialBatch(), messages: { keep: 0, append: history, openToolCalls: false }, records: [streamRecord("t1", "s1")] };
        await new CommitCoordinator(backend).commit(first, lease);
        const candidates = ["a", "b"].map((suffix, index): CommitBatch => ({
          ...nextBatch(first, suffix, { keep: index + 1, append: [human(suffix, "m-" + suffix)], openToolCalls: false }),
          records: [streamRecord("t1", "s-" + suffix)],
        }));
        const results = await Promise.allSettled(candidates.map((batch) =>
          new CommitCoordinator(backend).commit(batch, lease)));
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
        expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: { code: "CommitConflict" } });
        expect((await backend.checkpoints.list("t1")).map((cp) => cp.revision)).toEqual([1, 2]);
        const winner = results.findIndex((result) => result.status === "fulfilled");
        expect((await backend.checkpoints.history("t1", {})).items)
          .toEqual([...history.slice(0, winner + 1), ...candidates[winner]!.messages.append]);
        const whole = (await backend.checkpoints.get("cp-t1"))!;
        expect(whole.state.messages).toEqual(history);
        expect(await backend.checkpoints.get("cp-t1", { messages: false })).toEqual({ ...whole, state: { ...whole.state, messages: [] } });
        expect((await backend.executions.listRecords("streams", "t1")).map((stream) => stream.id).sort(compareOrdinal))
          .toEqual([candidates[winner]!.records[0]!.id, "s1"]);
        expect(await backend.checkpoints.get(candidates[1 - winner]!.checkpoint.id)).toBeNull();
        expect(await backend.commits.lookupCommit(candidates[1 - winner]!.commitId)).toBeNull();
      } finally {
        await backend.close();
      }
    });
    it("lets another owner take over an expired lease and fences the old owner", async () => {
      const backend = await factory();
      try {
        const old = await backend.ownership.acquire({ threadId: "t1", ownerToken: "old", ttlMs: 300 });
        await expect(backend.ownership.acquire({ threadId: "t1", ownerToken: "new", ttlMs: 60000 }))
          .rejects.toMatchObject({ code: "OwnerActive" });
        await new Promise((resolve) => setTimeout(resolve, 600));
        await expect(backend.commits.commit(initialBatch(), old)).rejects.toMatchObject({ code: "OwnershipLost" });
        const current = await backend.ownership.acquire({ threadId: "t1", ownerToken: "new", ttlMs: 60000 });
        expect(current.fencingToken).toBeGreaterThan(old.fencingToken);
        await expect(backend.ownership.renew(old, 60000)).rejects.toMatchObject({ code: "OwnershipLost" });
        await expect(new CommitCoordinator(backend).commit(initialBatch(), old)).rejects.toMatchObject({ code: "OwnershipLost" });
        expect(await backend.threads.get("t1")).toBeNull();
        await expect(new CommitCoordinator(backend).commit(initialBatch(), current)).resolves.toMatchObject({ revision: 1 });
      } finally {
        await backend.close();
      }
    });
    it("refuses to purge a Thread that is not deleted or still has a live lease", async () => {
      const backend = await factory();
      try {
        const threads = new ThreadService(backend);
        const thread = await threads.create({ scope: { userId: "u" } });
        await expect(backend.threads.purge(thread.id)).rejects.toMatchObject({ code: "ThreadNotDeleted" });
        await threads.delete(thread.id);
        const lease = await backend.ownership.acquire({ threadId: thread.id, ownerToken: "owner", ttlMs: 60000 });
        await expect(backend.threads.purge(thread.id)).rejects.toMatchObject({ code: "ThreadBusy" });
        expect(await backend.threads.get(thread.id, { includeDeleted: true })).not.toBeNull();
        await backend.ownership.release(lease);
        await backend.threads.purge(thread.id);
        expect(await backend.threads.get(thread.id, { includeDeleted: true })).toBeNull();
        await expect(backend.threads.purge("missing-thread")).rejects.toMatchObject({ code: "ThreadNotFound" });
      } finally {
        await backend.close();
      }
    });
    it("creating a Thread id that exists is RegistrationConflict, also when two creates race", async () => {
      const backend = await factory();
      try {
        const threads = new ThreadService(backend);
        await threads.create({ id: "live" });
        await expect(threads.create({ id: "live" })).rejects.toMatchObject({ code: "RegistrationConflict" });
        await threads.create({ id: "deleted" });
        await threads.delete("deleted");
        await expect(threads.create({ id: "deleted" })).rejects.toMatchObject({ code: "RegistrationConflict" });
        const results = await Promise.allSettled([
          new ThreadService(backend).create({ id: "race" }),
          new ThreadService(backend).create({ id: "race" }),
        ]);
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
        expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: { code: "RegistrationConflict" } });
      } finally { await backend.close(); }
    });
    it("rejects duplicate record entries in one batch with InvalidData and stores nothing", async () => {
      const backend = await factory();
      try {
        const threadId = "dup";
        const stream = streamRecord(threadId, "dup-stream");
        const lease = await backend.ownership.acquire({ threadId, ownerToken: "owner", ttlMs: 60000 });
        await expect(new CommitCoordinator(backend).commit({ ...initialBatch(threadId), records: [stream, stream] }, lease))
          .rejects.toMatchObject({ code: "InvalidData", details: { target: "record" } });
        expect(await backend.threads.get(threadId)).toBeNull();
        await expect(new CommitCoordinator(backend).commit({ ...initialBatch(threadId), records: [stream] }, lease))
          .resolves.toMatchObject({ revision: 1 });
      } finally { await backend.close(); }
    });
    it("stores owned state with compare-and-set by owner key", async () => {
      const backend = await factory();
      try {
        const key = { ownerType: "agent", ownerId: "a", pluginId: "p", namespace: "n" } as const;
        const state = (patch: Partial<PluginStateSnapshot> = {}): PluginStateSnapshot =>
          ({ ...key, version: 1, revision: 1, data: { count: 1 }, ...patch });
        expect(await backend.ownedState.get(key)).toBeNull();
        await backend.ownedState.compareAndSet(state(), 0);
        expect(await backend.ownedState.get(key)).toEqual(state());
        await expect(backend.ownedState.compareAndSet(state({ revision: 2 }), 0)).rejects.toMatchObject({ code: "CommitConflict" });
        await expect(backend.ownedState.compareAndSet(state({ revision: 3 }), 1)).rejects.toMatchObject({ code: "CommitConflict" });
        await backend.ownedState.compareAndSet(state({ revision: 2, data: { count: 2 } }), 1);
        for (const ownerType of ["thread", "stream", "turn"] as const)
          await expect(backend.ownedState.compareAndSet(state({ ownerType, revision: 1 }), 0))
            .rejects.toMatchObject({ code: "InvalidConfiguration" });
        for (const patch of [{ ownerType: "session" }, { ownerId: "b" }, { pluginId: "q" }, { namespace: "m" }] as const) {
          expect(await backend.ownedState.get({ ...key, ...patch })).toBeNull();
          await backend.ownedState.compareAndSet(state({ ...patch, data: JSON.stringify(patch) }), 0);
          expect(await backend.ownedState.get({ ...key, ...patch })).toEqual(state({ ...patch, data: JSON.stringify(patch) }));
        }
        expect(await backend.ownedState.get(key)).toEqual(state({ revision: 2, data: { count: 2 } }));
      } finally { await backend.close(); }
    });
    it("pages and lists live Threads by scope in creation order", async () => {
      const backend = await factory();
      try {
        let second = 0;
        const threads = new ThreadService(backend, randomIds, { now: () => `2026-10-15T00:00:0${second}.000Z` });
        const scope = { userId: "pager" };
        await threads.create({ id: "thread-z", scope });
        // Same createdAt: the id breaks the tie by code point ("Z" < "a" < "é"), not by insertion.
        second = 1;
        for (const id of ["thread-é", "thread-Z", "thread-a"]) await threads.create({ id, scope });
        await threads.create({ id: "thread-other", scope: { userId: "other" } });
        second = 2;
        await threads.create({ id: "thread-deleted", scope });
        await threads.delete("thread-deleted");
        const expected = ["thread-z", "thread-Z", "thread-a", "thread-é"];
        const seen: string[] = [];
        let cursor: string | undefined;
        do {
          const page = await backend.threads.page({ scope, limit: 2, cursor });
          seen.push(...page.items.map((thread) => thread.id));
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        expect(seen).toEqual(expected);
        expect((await backend.threads.list({ scope })).map((thread) => thread.id)).toEqual(expected);
        expect((await backend.threads.list()).map((thread) => thread.id).sort(compareOrdinal))
          .toEqual([...expected, "thread-other"].sort(compareOrdinal));
        const first = await backend.threads.page({ scope, limit: 2 });
        await expect(backend.threads.page({ scope: { userId: "other" }, cursor: first.nextCursor! }))
          .rejects.toMatchObject({ code: "InvalidCursor" });
        for (const limit of [0, 201])
          await expect(backend.threads.page({ scope, limit })).rejects.toMatchObject({ code: "InvalidConfiguration" });
        expect(await backend.threads.get("thread-deleted")).toBeNull();
        expect(await backend.threads.get("thread-deleted", { includeDeleted: true })).toMatchObject({ id: "thread-deleted", deleted: true });
      } finally { await backend.close(); }
    });
    it("keeps the Agent of a Thread and pages by it", async () => {
      const backend = await factory();
      try {
        const threads = new ThreadService(backend), scope = { userId: "u" }, none = { items: [], nextCursor: null };
        const create = (id: string, agentId?: string, userId = "u") => threads.create({ id, scope: { userId } }, { agentId });
        expect(await create("a1", "a")).toMatchObject({ agentId: "a" });
        expect(await create("free")).toMatchObject({ agentId: null });
        await create("b1", "b");
        await create("a2", "a");
        await create("a-other", "a", "other");
        const ids = async (query: Parameters<typeof backend.threads.page>[0]) =>
          (await backend.threads.page(query)).items.map((thread) => thread.id).sort(compareOrdinal);
        expect(await ids({ agentId: "a" })).toEqual(["a-other", "a1", "a2"]);
        expect(await ids({ agentId: "a", scope })).toEqual(["a1", "a2"]);
        expect(await ids({ scope })).toEqual(["a1", "a2", "b1", "free"]);
        const first = await backend.threads.page({ agentId: "a", limit: 1 });
        expect((await backend.threads.page({ agentId: "a", limit: 5, cursor: first.nextCursor! })).items).toHaveLength(2);
        for (const query of [{ agentId: "b" }, {}])
          await expect(backend.threads.page({ ...query, cursor: first.nextCursor! })).rejects.toMatchObject({ code: "InvalidCursor" });
        for (const agentId of ["missing", "a\u0000b", "a\ud800b"]) expect(await backend.threads.page({ agentId })).toEqual(none);
        // Later commits keep it, and a deleted Thread leaves the list.
        await threads.rename("a1", "named");
        expect(await backend.threads.get("a1")).toMatchObject({ agentId: "a", metadata: { title: "named" } });
        await threads.delete("a1");
        expect(await ids({ agentId: "a", scope })).toEqual(["a2"]);
        // A fork belongs to the Agent that made it, by default the source's.
        expect(await new ForkService(backend).fork("a2")).toMatchObject({ agentId: "a", parentThreadId: "a2" });
        expect(await new ForkService(backend, [], "b").fork("a2")).toMatchObject({ agentId: "b", parentThreadId: "a2" });
      } finally { await backend.close(); }
    });
    it("lists an Agent's executions across Threads, newest first", async () => {
      const backend = await factory();
      try {
        /** One Thread with one execution, `held` by a live owner or not. */
        const run = async (id: string, second: number, change: { agentId?: string; scope?: { userId: string }; status?: "completed" } = {}, held = false) => {
          const threadId = "thread-" + id, scope = change.scope ?? { userId: "u" };
          const { data } = streamRecord(threadId, id) as Extract<RecordEntry, { kind: "streams" }>;
          const batch = initialBatch(threadId);
          batch.checkpoint.state.scope = scope;
          const lease = await backend.ownership.acquire({ threadId, ownerToken: "owner", ttlMs: 60000 });
          await backend.commits.commit({
            ...batch, records: [{ kind: "streams", id, threadId, data: { ...data, ...change, scope, startedAt: `2026-10-15T00:00:0${second}.000Z` } }],
          }, lease);
          if (!held) await backend.ownership.release(lease);
          return { batch, threadId };
        };
        await run("oldest", 1);
        // Same start: the id breaks the tie by code point.
        for (const id of ["é", "Z", "a"]) await run(id, 2);
        const taken = await run("newest", 3, {}, true);
        await run("other-agent", 4, { agentId: "other" });
        await run("other-scope", 5, { scope: { userId: "other" } });
        await run("done", 6, { status: "completed" });
        const gone = await run("deleted", 7);
        const lease = await backend.ownership.acquire({ threadId: gone.threadId, ownerToken: "owner", ttlMs: 60000 });
        await backend.commits.commit({ ...nextBatch(gone.batch, "deleted", { keep: 0, append: [], openToolCalls: false }), deleteThread: true }, lease);

        const query = { agentId: "agent", scope: { userId: "u" }, status: "running" } as const;
        const seen: string[] = [];
        let cursor: string | undefined;
        do {
          const page = await backend.executions.listStreams({ ...query, limit: 2, cursor });
          seen.push(...page.items.map(({ id }) => id));
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        expect(seen).toEqual(["newest", "é", "a", "Z", "oldest"]);
        const all = await backend.executions.listStreams({ agentId: "agent" });
        expect(all.items.map(({ id }) => id)).toEqual(["done", "other-scope", ...seen]);
        expect(all.nextCursor).toBeNull();
        // Only a live owner's Thread is owned, whatever the stored status says.
        expect(all.items.filter(({ owned }) => owned).map(({ threadId }) => threadId)).toEqual([taken.threadId]);
        const { owned: _owned, ...stored } = all.items[0]!;
        expect(stored).toEqual(await backend.executions.get("streams", "done"));

        const first = await backend.executions.listStreams({ ...query, limit: 1 });
        for (const other of [{ ...query, agentId: "other" }, { ...query, status: "completed" as const }, { ...query, scope: { userId: "other" } }])
          await expect(backend.executions.listStreams({ ...other, cursor: first.nextCursor! })).rejects.toMatchObject({ code: "InvalidCursor" });
        for (const limit of [0, 201]) await expect(backend.executions.listStreams({ ...query, limit })).rejects.toMatchObject({ code: "InvalidConfiguration" });
      } finally { await backend.close(); }
    });
    it("forks at safe points and keeps the source while a fork references it", async () => {
      const backend = await factory();
      try {
        const threads = new ThreadService(backend), forks = new ForkService(backend);
        await expect(forks.fork("missing-thread")).rejects.toMatchObject({ code: "ThreadNotFound" });
        const source = await threads.create({
          scope: { userId: "u" }, messages: [MessageCodec.encode(new HumanMessage("ask", { id: "m1" }))],
        });
        const call = MessageCodec.encode(new AssistantMessage([
          { type: "tool-call", toolName: "lookup", toolCallId: "call", arguments: {} },
        ], { id: "m2" }));
        await threads.mutate(source.id, (cp) => ({ ...cp, state: { ...cp.state, messages: [...cp.state.messages, call] } }));
        await expect(forks.fork(source.id, { atCheckpointId: "missing-checkpoint" })).rejects.toMatchObject({ code: "CheckpointNotFound" });
        await expect(forks.fork(source.id, { atMessageId: "m2" })).rejects.toMatchObject({ code: "UnsafeForkPoint" });
        const fork = await forks.fork(source.id, { atMessageId: "m1" });
        expect(fork).toMatchObject({ parentThreadId: source.id, sourceCheckpointId: source.currentCheckpointId, scope: { userId: "u" } });
        await threads.delete(source.id);
        await expect(backend.threads.purge(source.id)).rejects.toMatchObject({ code: "ThreadReferenced" });
        expect(await backend.threads.get(source.id, { includeDeleted: true })).toMatchObject({ id: source.id });
      } finally { await backend.close(); }
    });
    it("close is idempotent and every later call rejects Disposed", async () => {
      const backend = await factory();
      await Promise.all([backend.close(), backend.close()]);
      await backend.close();
      const lease = { threadId: "t1", ownerToken: "o", fencingToken: 1, expiresAt: "2026-10-15T00:01:00.000Z" };
      const session: SessionRecord = {
        id: "s1", agentId: "agent", scope: {}, metadata: {}, selectedThreadId: null,
        selectedModel: { ref: { providerId: "test", modelId: "test" } }, revision: 1,
        createdAt: "2026-10-15T00:00:00.000Z", updatedAt: "2026-10-15T00:00:00.000Z",
      };
      const owned: PluginStateSnapshot = { ownerType: "agent", ownerId: "a", pluginId: "p", namespace: "n", version: 1, revision: 1, data: null };
      // Every port method, writes included: a backend that guards only reads fails here.
      for (const call of [
        () => backend.records.append({ namespace: "ns", data: null }),
        () => backend.records.get("ns", "r1"),
        () => backend.records.list({ namespace: "ns" }),
        () => backend.sessions.get("s1"),
        () => backend.sessions.page({ agentId: "agent" }),
        () => backend.sessions.compareAndSet(session, 0),
        () => backend.ownedState.get(owned),
        () => backend.ownedState.compareAndSet(owned, 0),
        () => backend.threads.purge("t1"),
        () => backend.threads.get("t1"),
        () => backend.threads.page({}),
        () => backend.threads.list(),
        () => backend.executions.page("streams", "t1", {}),
        () => backend.executions.listStreams({ agentId: "agent" }),
        () => backend.executions.get("streams", "s1"),
        () => backend.executions.listRecords("streams", "t1"),
        () => backend.checkpoints.page("t1", {}),
        () => backend.checkpoints.history("t1", {}),
        () => backend.checkpoints.get("cp-t1"),
        () => backend.checkpoints.list("t1"),
        () => backend.commits.commit(initialBatch(), lease),
        () => backend.commits.lookupCommit("c1"),
        () => backend.ownership.acquire({ threadId: "t1", ownerToken: "o", ttlMs: 1000 }),
        () => backend.ownership.renew(lease, 1000),
        () => backend.ownership.release(lease),
      ])
        await expect(call()).rejects.toMatchObject({ code: "Disposed" });
    });
  });
}
