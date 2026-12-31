import { expect, test } from "vitest";
import { graphStatusOf, readNewest, statusOf } from "../src/lib/runs.js";

test("a run is cut off when storage says running and nobody holds it", () => {
  expect(statusOf({ status: "running", owned: true })).toBe("running");
  expect(statusOf({ status: "running", owned: false })).toBe("cut off");
  expect(statusOf({ status: "interrupted", owned: false })).toBe("cut off");
  expect(statusOf({ status: "interrupted", owned: true })).toBe("running");
  expect(statusOf({ status: "completed", owned: false })).toBe("completed");
  expect(graphStatusOf({ status: "running", leaseExpiresAt: "2026-01-01T00:00:10.000Z" }, Date.parse("2026-01-01T00:00:09.000Z"))).toBe("running");
  expect(graphStatusOf({ status: "running", leaseExpiresAt: "2026-01-01T00:00:10.000Z" }, Date.parse("2026-01-01T00:00:10.000Z"))).toBe("cut off");
});

test("reads the newest runs page by page and stops at the first that is too old", async () => {
  const all = Array.from({ length: 120 }, (_, index) => 1_000 - index), asked: number[] = [];
  const list = async ({ cursor, limit }: { cursor?: string; limit: number }) => {
    const from = Number(cursor ?? 0);
    asked.push(limit);
    return { items: all.slice(from, from + limit), nextCursor: from + limit < all.length ? String(from + limit) : null };
  };
  const at = (item: number) => new Date(item).toISOString();
  expect(await readNewest(list, at, 60, null)).toEqual({ items: all.slice(0, 60), more: true });
  expect(asked).toEqual([50, 10]);
  expect(await readNewest(list, at, 200, null)).toEqual({ items: all, more: false });
  expect(await readNewest(list, at, 200, 945)).toEqual({ items: all.slice(0, 56), more: false });
});
