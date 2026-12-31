import { fail, errorInfo } from "../errors.js";
import { assertJson, assertStorableJson, hasUnstorableText, immutable } from "../helpers/json.js";
import { jsonSnapshots } from "../helpers/json-snapshot.js";
import { checkStorable, DATA_TARGET, invalid } from "../helpers/schema-data.js";
import { validateMessage } from "../messages/codec.js";
import type { MessageData } from "../messages/message.js";
import type { CheckpointCause, ThreadInfo } from "./schema.js";
import { TERMINAL_STREAM_STATUSES, type StreamRecord } from "../trace/records.js";
import type {
  CommitBatch,
  CommitReceipt,
  Lease,
  StorageBackend,
} from "./storage-ports.js";

const INVALID_MESSAGE = "InvalidMessage";
const DUPLICATE_MESSAGE = "Duplicate message ID";
const COMMIT_CONFLICT = "CommitConflict";
const TERMINAL: CheckpointCause = "Terminal";
const DUPLICATE_RECORD_ISSUE = "expected an id unique within its kind";
// Validated messages and batches. Only frozen, proven JSON enters: such an object cannot change afterwards.
const validMessages = new WeakSet<object>();
const validBatches = new WeakSet<object>();

export function buildThreadInfo(
  batch: CommitBatch,
  head: ThreadInfo | null | undefined,
  stream: StreamRecord | null | undefined,
): ThreadInfo {
  const cp = batch.checkpoint;
  return {
    id: batch.threadId,
    agentId: head ? head.agentId : batch.agentId ?? null,
    scope: cp.state.scope,
    metadata: cp.state.metadata,
    revision: cp.revision,
    currentCheckpointId: cp.id,
    activeStreamId:
      stream &&
        !TERMINAL_STREAM_STATUSES.includes(stream.status)
        ? stream.id
        : null,
    createdAt: head?.createdAt ?? cp.createdAt,
    updatedAt: cp.createdAt,
    parentThreadId:
      batch.lineage?.parentThreadId ?? head?.parentThreadId ?? null,
    sourceCheckpointId:
      batch.lineage?.sourceCheckpointId ?? head?.sourceCheckpointId ?? null,
    deleted: batch.deleteThread ?? false,
  };
}
export function canonicalJson(value: unknown): string {
  assertJson(value);
  const encode = (x: any): string =>
    Array.isArray(x)
      ? "[" + x.map(encode).join(",") + "]"
      : x && typeof x === "object"
        ? "{" +
        Object.keys(x)
          .sort()
          .map((k) => JSON.stringify(k) + ":" + encode(x[k]))
          .join(",") +
        "}"
        : JSON.stringify(x);
  return encode(value);
}
export async function fingerprint(value: unknown): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonicalJson(value)),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
export const commitFingerprint = (batch: CommitBatch): Promise<string> =>
  fingerprint(batch);
function checkMessage(message: MessageData): void {
  if (validMessages.has(message)) return;
  if (hasUnstorableText(message)) fail(INVALID_MESSAGE, "Message contains U+0000 or a lone surrogate");
  validateMessage(message);
  if (jsonSnapshots.has(message)) validMessages.add(message);
}
/** The rules over a whole history: unique message ids, matched tool results and, at the end, no open tool call. */
export function validateMessageHistory(messages: readonly MessageData[], cause: CheckpointCause): void {
  const ids = new Set<string>(),
    pending = new Set<string>(),
    resolved = new Set<string>();
  for (const message of messages) {
    checkMessage(message);
    if (ids.has(message.id)) fail(INVALID_MESSAGE, DUPLICATE_MESSAGE);
    ids.add(message.id);
    for (const part of message.content)
      if (part.type === "tool-call") {
        if (
          message.role !== "assistant" ||
          pending.has(part.toolCallId) ||
          resolved.has(part.toolCallId)
        )
          fail(INVALID_MESSAGE, "Invalid tool call");
        pending.add(part.toolCallId);
      }
    if (message.role === "tool") {
      if (!pending.has(message.toolCallId!))
        fail(INVALID_MESSAGE, "Unmatched tool result");
      pending.delete(message.toolCallId!);
      resolved.add(message.toolCallId!);
    }
  }
  if (cause === TERMINAL && pending.size)
    fail(
      INVALID_MESSAGE,
      "Terminal checkpoint contains unresolved tool calls",
    );
}
/** The ids of the tool calls that `messages` leave without a result. */
export function openToolCalls(messages: readonly MessageData[]): Set<string> {
  const open = new Set<string>();
  for (const message of messages) {
    for (const part of message.content)
      if (part.type === "tool-call") open.add(part.toolCallId);
    if (message.role === "tool") open.delete(message.toolCallId!);
  }
  return open;
}
/** What a commit writes of `next`, the history that follows the `stored` one. Checks the whole history when it changed or ends, because a batch carries only the change. */
export function historyChange(
  stored: readonly MessageData[],
  next: readonly MessageData[],
  cause: CheckpointCause,
): CommitBatch["messages"] {
  let keep = 0;
  while (keep < next.length && stored[keep] === next[keep]) keep++;
  if (cause === TERMINAL || keep < stored.length || keep < next.length)
    validateMessageHistory(next, cause);
  return { keep, append: next.slice(keep), openToolCalls: openToolCalls(next).size > 0 };
}

/** Checks what a batch alone can show; `historyChange` checks the history it continues. */
export function validateBatch(batch: CommitBatch): void {
  if (validBatches.has(batch)) return;
  assertJson(batch);
  const cp = batch.checkpoint;
  if (
    cp.threadId !== batch.threadId ||
    cp.revision !== batch.expectedRevision + 1 ||
    cp.schemaVersion !== 1
  )
    fail(COMMIT_CONFLICT, "Checkpoint identity/revision mismatch");
  const { keep, append } = batch.messages;
  if (!Number.isSafeInteger(keep) || keep < 0)
    fail(COMMIT_CONFLICT, "Kept message count is invalid");
  if (typeof batch.messages.openToolCalls !== "boolean")
    fail(COMMIT_CONFLICT, "Open tool call flag is invalid");
  append.forEach(checkMessage);
  if (new Set(append.map((message) => message.id)).size !== append.length)
    fail(INVALID_MESSAGE, DUPLICATE_MESSAGE);
  for (const entry of batch.records)
    if (
      entry.threadId !== batch.threadId ||
      entry.id !== ("id" in entry.data ? entry.data.id : entry.id)
    )
      fail(COMMIT_CONFLICT, "Record membership mismatch");
  const seen = new Set<string>(), duplicates: string[] = [];
  batch.records.forEach((entry, index) => {
    const key = canonicalJson([entry.kind, entry.id]);
    if (seen.has(key)) duplicates.push(`records.${index}.id: ${DUPLICATE_RECORD_ISSUE}`);
    seen.add(key);
  });
  if (duplicates.length) invalid(DATA_TARGET.RECORD, duplicates);
  batch.records.forEach((entry, index) => checkStorable(entry.data, DATA_TARGET.RECORD, undefined, `records.${index}.data`));
  for (const state of cp.state.pluginStates) checkStorable(state.data, DATA_TARGET.STATE, { namespace: state.namespace });
  checkStorable(cp.state.metadata, DATA_TARGET.METADATA);
  // The rest: messages were checked above with their own error code, the fields set to null here with their target.
  assertStorableJson({
    ...(batch as CommitBatch),
    messages: null,
    records: batch.records.map((entry) => ({ ...entry, data: null })),
    checkpoint: {
      ...cp,
      state: { ...cp.state, metadata: null, pluginStates: cp.state.pluginStates.map((state) => ({ ...state, data: null })) },
    },
  });
  if (jsonSnapshots.has(batch)) validBatches.add(batch);
}
/** Copies the batch into an immutable snapshot, then checks that. */
export function checkedBatch(batch: CommitBatch): CommitBatch {
  batch = immutable(batch);
  validateBatch(batch);
  return batch;
}
export class CommitCoordinator {
  constructor(private readonly backend: StorageBackend) { }
  async commit(batch: CommitBatch, lease: Lease): Promise<CommitReceipt> {
    batch = checkedBatch(batch);
    try {
      return await this.backend.commits.commit(batch, lease);
    } catch (error) {
      const info = errorInfo(error, { source: "storage", backendId: this.backend.id });
      // CommitConflict is the backend's answer, not a lost one: the receipt under this id may be another payload's.
      if (info.code !== COMMIT_CONFLICT) {
        const receipt = await this.backend.commits.lookupCommit(batch.commitId).catch(() => null);
        if (receipt?.checkpointId === batch.checkpoint.id) return receipt;
      }
      throw error;
    }
  }
}
