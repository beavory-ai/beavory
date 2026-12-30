import type { Database } from "./database.js";
import type { SQLInputValue } from "./database.js";
import {
  normalizeScope,
  immutable,
  fail,
  pageAfter,
  limitOf,
  encodeCursor,
  historyCursor,
  matchesScope,
  type PageOptions,
  type Page,
  type Scope,
  type ThreadInfo,
  type HistoryOptions,
  type HistoryDataPage,
  type StateQuery,
  type CheckpointInfo,
  type MessageData,
} from "@beavory/core";

const UNRESOLVED_TOOL_CALLS = "UnresolvedToolCalls";

/** Values and keys are parameters, including keys containing JSON-path punctuation. */
export function scopePredicate(
  scope: Scope = {},
  column = "body",
): { sql: string; values: SQLInputValue[] } {
  normalizeScope(scope);
  const values: SQLInputValue[] = [];
  const parts = Object.entries(scope).map(([key, value]) => {
    values.push(key);
    if (typeof value === "boolean") {
      values.push(value ? "true" : "false");
      return `EXISTS(SELECT 1 FROM json_each(json_extract(${column},'$.scope')) s WHERE s.key=? AND s.type=?)`;
    }
    values.push(value);
    return `EXISTS(SELECT 1 FROM json_each(json_extract(${column},'$.scope')) s WHERE s.key=? AND s.type ${typeof value === "number" ? "IN ('integer','real')" : "='text'"} AND s.value=?)`;
  });
  return { sql: parts.length ? parts.join(" AND ") : "1", values };
}

export function sqlPage<T>(
  db: Database,
  table: string,
  where: string,
  values: SQLInputValue[],
  options: PageOptions,
  binding: string,
  dateColumn: string,
  map: (row: Record<string, any>) => T = (row) =>
    immutable(JSON.parse(row.body)),
  columns = "*",
  newestFirst = false,
): Page<T> {
  const [beyond, order] = newestFirst ? ["<", " DESC"] : [">", ""];
  const after = pageAfter(options, binding),
    limit = limitOf(options.limit);
  const filter = after
    ? ` AND (${dateColumn}${beyond}? OR (${dateColumn}=? AND id COLLATE BINARY${beyond}?))`
    : "";
  const rows = db
    .prepare(
      `SELECT ${columns},${dateColumn} AS page_date FROM ${db.prefix}${table} WHERE ${where}${filter} ORDER BY ${dateColumn}${order},id COLLATE BINARY${order} LIMIT ?`,
    )
    .all(
      ...values,
      ...(after ? [after[0], after[0], after[1]] : []),
      limit + 1,
    ) as Record<string, any>[];
  const selected = rows.slice(0, limit),
    last = selected.at(-1);
  return {
    items: selected.map(map),
    nextCursor:
      rows.length > limit
        ? encodeCursor({ v: 2, binding, after: [last!.page_date, last!.id] })
        : null,
  };
}

export function historyPage(
  db: Database,
  id: string,
  options: HistoryOptions,
  query: StateQuery = {},
): HistoryDataPage {
  const row = db
    .prepare(`SELECT body FROM ${db.prefix}threads WHERE id=? AND deleted=0`)
    .get(id) as { body: string } | undefined;
  const head = row ? (JSON.parse(String(row.body)) as ThreadInfo) : null;
  if (!head || !matchesScope(head.scope, query.scope))
    fail("ThreadNotFound", "Thread does not match query");
  const { binding, cursor } = historyCursor(id, options, query),
    limit = limitOf(options.limit);
  const cp = db
    .prepare(
      `SELECT id,revision,message_count FROM ${db.prefix}checkpoints WHERE thread_id=? AND id=?`,
    )
    .get(
      id,
      cursor?.checkpointId ??
      options.atCheckpointId ??
      head.currentCheckpointId,
    ) as { id: string; revision: number; message_count: number } | undefined;
  if (!cp) fail("CheckpointNotFound", "No checkpoint for history");
  const end = cursor?.end ?? Number(cp.message_count);
  if (end > Number(cp.message_count))
    fail("InvalidCursor", "Invalid history position");
  const begin = Math.max(0, end - limit),
    revision = Number(cp.revision);
  const items = db
    .prepare(
      `SELECT body FROM ${db.prefix}messages WHERE thread_id=? AND position>=? AND position<? AND from_revision<=? AND (to_revision IS NULL OR ?<to_revision) ORDER BY position LIMIT ?`,
    )
    .all(id, begin, end, revision, revision, limit)
    .map((row) => immutable(JSON.parse(String((row as { body: string }).body))) as MessageData);
  return {
    items,
    checkpointId: String(cp.id),
    revision,
    nextCursor: begin
      ? encodeCursor({ v: 1, binding, checkpointId: cp.id, end: begin })
      : null,
  };
}

export function checkpointPage(
  db: Database,
  threadId: string,
  options: PageOptions,
): Page<CheckpointInfo> {
  return sqlPage(
    db,
    "checkpoints",
    "thread_id=?",
    [threadId],
    options,
    "checkpoints:" + threadId,
    "created_at",
    (row) => ({
      id: row.id,
      threadId,
      revision: row.revision,
      createdAt: row.created_at,
      cause: row.cause,
      forkable: !row.open_tool_calls,
      unsafeReason: row.open_tool_calls ? UNRESOLVED_TOOL_CALLS : null,
    }),
    "id,revision,created_at,cause,open_tool_calls",
  );
}
