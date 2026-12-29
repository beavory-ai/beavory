import { canonicalJson, decodeCursor, encodeCursor, fail, type Page, type PageOptions, type Scope } from "@beavory/core";
import type { GraphRunsQuery } from "./store.js";

const CURSOR_VERSION = 1;
const INVALID_CURSOR = "InvalidCursor";

/** The cursor binding of a run listing: a cursor only continues the query that made it. */
export const graphRunsBinding = (query: GraphRunsQuery): string =>
  canonicalJson({ graphId: query.graphId, status: query.status ?? null, scope: query.scope ?? {} });

export const graphStepsBinding = (graphId: string, runId: string, scope?: Scope): string =>
  canonicalJson({ graphId, runId, scope: scope ?? {} });

export const graphAgentsBinding = (graphId: string, runId: string, scope?: Scope): string =>
  canonicalJson({ agentsOf: { graphId, runId }, scope: scope ?? {} });

/** Where a run listing continues: after `[createdAt, runId]`, or null without a cursor. */
export function graphRunsAfter(options: PageOptions, binding: string): [string, string] | null {
  const after = cursorAfter(options, binding);
  if (after === null) return null;
  if (!Array.isArray(after) || after.length !== 2 || after.some((part) => typeof part !== "string")) invalidCursor();
  return after as [string, string];
}

/** Where a step listing continues: after a step index, or null without a cursor. */
export function graphStepsAfter(options: PageOptions, binding: string): number | null {
  const after = cursorAfter(options, binding);
  if (after === null) return null;
  if (!Number.isSafeInteger(after) || (after as number) < 0) invalidCursor();
  return after as number;
}

/** Where an Agent run listing continues: after `[step, startedAt, id]`, or null without a cursor. */
export function graphAgentsAfter(options: PageOptions, binding: string): [number, string, string] | null {
  const after = cursorAfter(options, binding);
  if (after === null) return null;
  if (!Array.isArray(after) || after.length !== 3 || !Number.isSafeInteger(after[0]) || after[0] < 0 || typeof after[1] !== "string" || typeof after[2] !== "string") invalidCursor();
  return after as [number, string, string];
}

// Cursors are plain encoded JSON a client can rewrite, so their position is checked before it reaches a query.
function cursorAfter(options: PageOptions, binding: string): unknown {
  if (!options.cursor) return null;
  const cursor = decodeCursor(options.cursor);
  if (!cursor || cursor.v !== CURSOR_VERSION || cursor.binding !== binding) invalidCursor();
  return cursor.after ?? invalidCursor();
}

const invalidCursor = (): never => fail(INVALID_CURSOR, "Cursor belongs to another query");

/** Builds a page from up to `limit + 1` ordered rows; the extra row only signals that another page exists. */
export function graphPage<T>(rows: readonly T[], limit: number, binding: string, key: (row: T) => unknown): Page<T> {
  const items = rows.slice(0, limit);
  return {
    items,
    nextCursor: rows.length > limit ? encodeCursor({ v: CURSOR_VERSION, binding, after: key(items.at(-1)!) }) : null,
  };
}
