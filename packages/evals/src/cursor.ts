import { canonicalJson, decodeCursor, encodeCursor, fail, type Page, type PageOptions } from "@beavory/core";

const CURSOR_VERSION = 1;
const INVALID_CURSOR = "InvalidCursor";

/** The cursor binding of a listing: a cursor only continues the query that made it. */
export function evalBinding(list: "datasets" | "cases" | "experiments" | "results" | "runScores", { cursor: _cursor, limit: _limit, scope, ...query }: PageOptions & { scope?: unknown }): string {
  return canonicalJson({ list, ...Object.fromEntries(Object.entries(query).filter(([, value]) => value !== undefined)), scope: scope ?? {} });
}

/** Where a listing continues: after `[createdAt, id]`, for run scores `[ranAt, id]`, or null without a cursor. Cursors are JSON a client can rewrite. */
export function evalAfter(options: PageOptions, binding: string): [string, string] | null {
  if (!options.cursor) return null;
  const cursor = decodeCursor(options.cursor), after = cursor?.after;
  if (cursor?.v !== CURSOR_VERSION || cursor.binding !== binding || !Array.isArray(after) || after.length !== 2 || after.some((part) => typeof part !== "string"))
    fail(INVALID_CURSOR, "Cursor belongs to another query");
  return after as [string, string];
}

/** Builds a page from up to `limit + 1` ordered rows; the extra row only signals that another page exists. */
export function evalPage<T extends { id: string; createdAt: string; ranAt?: string }>(rows: readonly T[], limit: number, binding: string): Page<T> {
  const items = rows.slice(0, limit), last = items.at(-1);
  return { items, nextCursor: rows.length > limit ? encodeCursor({ v: CURSOR_VERSION, binding, after: [last!.ranAt ?? last!.createdAt, last!.id] }) : null };
}
