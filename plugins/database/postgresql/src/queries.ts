import type { PoolClient } from "pg";
import {
  canonicalJson,
  immutable,
  normalizeScope,
  pageAfter,
  limitOf,
  encodeCursor,
  type Scope,
  type PageOptions,
  type Page,
} from "@beavory/core";

const NUL = "\u0000";
const hasNul = (value: unknown): boolean => typeof value === "string" && value.includes(NUL);

export function scopeFilter(scope: Scope = {}, values: unknown[], column = "body->'scope'"): string {
  normalizeScope(scope);
  const parts = Object.entries(scope).flat();
  // PostgreSQL would read the scope of every row, and expect it to match few.
  if (!parts.length) return "TRUE";
  if (parts.some(hasNul)) return "FALSE";
  values.push(canonicalJson(scope));
  return `${column} @> $${values.length}::jsonb`;
}
/** The rows of a query. PostgreSQL refuses U+0000 in a parameter, and no stored text has it. */
export async function select(client: Pick<PoolClient, "query">, sql: string, values: unknown[]): Promise<any[]> {
  return values.some(hasNul) ? [] : (await client.query(sql, values)).rows;
}
export async function page<T>(
  client: Pick<PoolClient, "query">,
  table: string,
  where: string,
  values: unknown[],
  options: PageOptions,
  binding: string,
  date: string,
  map: (row: any) => T = (row) => immutable(row.body),
  columns = "*",
  newestFirst = false,
): Promise<Page<T>> {
  const [beyond, order] = newestFirst ? ["<", " DESC"] : [">", ""];
  const after = pageAfter(options, binding),
    limit = limitOf(options.limit);
  if (after) {
    values.push(after[0], after[1]);
    where += ` AND (${date},id COLLATE "C")${beyond}($${values.length - 1},$${values.length})`;
  }
  values.push(limit + 1);
  const { rows } = await client.query(
    `SELECT ${columns},${date} AS page_date FROM ${table} WHERE ${where} ORDER BY ${date}${order},id COLLATE "C"${order} LIMIT $${values.length}`,
    values,
  );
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
