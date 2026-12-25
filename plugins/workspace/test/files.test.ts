import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { replace } from "../src/files/edit.js";
import { parse, updateText } from "../src/files/patch.js";
import { createNew, publish } from "../src/files/publish.js";
import { readPage } from "../src/files/read.js";

const MAX_PAGE_BYTES = 50 * 1024;
const never = () => { };
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(resolve(tmpdir()), "beavory-files-"));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

async function* chunks(text: string, size: number): AsyncGenerator<Uint8Array> {
  const bytes = Buffer.from(text);
  for (let offset = 0; offset < bytes.length; offset += size) yield bytes.subarray(offset, offset + size);
}

it("keeps empty hunk lines as context between edits and ignores them after", () => {
  const changes = parse([
    "*** Begin Patch", "*** Update File: a.ts", "@@", " one", "", "-two", "+TWO", "",
    "*** Update File: b.ts", "@@", "-x", "+y", "*** End Patch", "",
  ].join("\n"));
  expect(changes).toHaveLength(2);
  expect(updateText("one\n\ntwo\nthree\n", changes[0]!.hunks!, "a.ts")).toBe("one\n\nTWO\nthree\n");
});

it("preserves the original and removes the staged file when cancelled after staging", async () => {
  const target = join(directory, "order.ts");
  await writeFile(target, "before");
  const paths: string[] = [];
  let checks = 0;
  const cancelOnSecondCheck = () => {
    if (++checks === 2) throw Object.assign(new Error("Filesystem operation cancelled"), { code: "Cancelled" });
  };
  await expect(publish({ path: "order.ts", target, text: "after", mode: (await stat(target)).mode & 0o777 }, paths, cancelOnSecondCheck))
    .rejects.toHaveProperty("code", "Cancelled");
  expect(paths).toEqual([]);
  expect(await readFile(target, "utf8")).toBe("before");
  expect(await readdir(directory)).toEqual(["order.ts"]);
});

it("creates new files without hard links and never replaces one", async () => {
  const temp = join(directory, "temp");
  const target = join(directory, "new.ts");
  await writeFile(temp, "new");
  const unsupported = () => Promise.reject(Object.assign(new Error("not supported"), { code: "ENOTSUP" }));
  await createNew(temp, target, "new", unsupported);
  expect(await readFile(target, "utf8")).toBe("new");
  await expect(createNew(temp, target, "other", unsupported)).rejects.toHaveProperty("code", "EEXIST");
  expect(await readFile(target, "utf8")).toBe("new");
});

it("preserves UTF-8 and CRLF across chunks", async () => {
  const page = await readPage(chunks("\u{1f642}\r\nnext", 2), 1, 1, 1, "example.txt", never);
  expect(page.text).toBe("\u{1f642}\r\n");
  expect(page.nextLine).toBe(2);
});

it("continues from the offset of the next line", async () => {
  const text = "one\ntwo\r\nthree\nfour";
  const first = await readPage(chunks(text, 3), 1, 1, 2, "log.txt", never);
  // The second line crosses the page limit partway through a chunk.
  const full = `${"a".repeat(MAX_PAGE_BYTES - 10)}\n${"b".repeat(20)}\n`;
  const wide = await readPage(chunks(full, 7), 1, 1, 9, "log.txt", never);
  expect([wide.nextLine, wide.nextOffset]).toEqual([2, MAX_PAGE_BYTES - 9]);
  expect([first.text, first.nextLine]).toEqual(["one\ntwo\r\n", 3]);
  const rest = Buffer.from(text).subarray(first.nextOffset).toString();
  const next = await readPage(chunks(rest, 3), 3, 4, 1, "log.txt", never);
  expect([next.text, next.nextLine]).toEqual(["four", null]);
});

it("preserves the BOM and mixed endings with Unicode offsets", () => {
  expect(replace("\uFEFFhi \u{1f642}\r\nsecond\nkeep\r\n", [{ oldText: "second\nkeep", newText: "new\nkept" }], "file"))
    .toBe("\uFEFFhi \u{1f642}\r\nnew\nkept\r\n");
});

it("rejects overlapping occurrences of one match", () => {
  expect(() => replace("aaa", [{ oldText: "aa", newText: "b" }], "file")).toThrow(expect.objectContaining({ code: "InvalidEdit" }));
});
