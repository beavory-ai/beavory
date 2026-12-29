import type { Page } from "@beavory/client";

const RECORDS_PER_PAGE = 100;

/** Every page of a list. */
export async function readAll<T>(list: (options: { cursor?: string; limit: number }) => Promise<Page<T>>): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | undefined;
  do {
    const page = await list({ cursor, limit: RECORDS_PER_PAGE });
    items.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return items;
}
