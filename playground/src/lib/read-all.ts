import type { Page } from "@beavory/client";

const RECORDS_PER_PAGE = 100;

type List<T> = (options: { cursor?: string; limit: number }) => Promise<Page<T>>;
/** The first `count` of a list, in as many pages as the server makes of them. */
export async function readSome<T>(list: List<T>, count: number): Promise<{ items: T[]; nextCursor: string | null }> {
  const items: T[] = [];
  let cursor: string | undefined;
  do {
    const page = await list({ cursor, limit: Math.min(RECORDS_PER_PAGE, count - items.length) });
    items.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor && items.length < count);
  return { items, nextCursor: cursor ?? null };
}
/** Every page of a list. */
export const readAll = async <T>(list: List<T>): Promise<T[]> => (await readSome(list, Infinity)).items;
