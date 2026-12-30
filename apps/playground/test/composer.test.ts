import { expect, it } from "vitest";
import { MAX_ATTACHMENT_BYTES, readFiles, shouldSend } from "../src/lib/composer";

it("sends on Enter only, and not while an input method is composing", () => {
  expect(shouldSend({ key: "Enter", shiftKey: false, isComposing: false })).toBe(true);
  expect(shouldSend({ key: "Enter", shiftKey: true, isComposing: false })).toBe(false);
  expect(shouldSend({ key: "Enter", shiftKey: false, isComposing: true })).toBe(false);
  expect(shouldSend({ key: "a", shiftKey: false, isComposing: false })).toBe(false);
  // Safari ends the composition before it reports the Enter that confirmed it.
  expect(shouldSend({ key: "Enter", shiftKey: false, isComposing: false, keyCode: 229 })).toBe(false);
});

it("reads files as base64 with their type", async () => {
  expect(await readFiles([new File(["hé"], "a.txt", { type: "text/plain" }), new File([new Uint8Array([255])], "b")], 0)).toEqual([
    { name: "a.txt", bytes: 3, mediaType: "text/plain", data: "aMOp" },
    { name: "b", bytes: 1, mediaType: "application/octet-stream", data: "/w==" },
  ]);
});

it("takes 11 MiB in total and refuses one byte more", async () => {
  expect(MAX_ATTACHMENT_BYTES).toBe(11 * 1024 * 1024);
  const file = (bytes: number) => new File([new Uint8Array(bytes)], "big.bin");
  expect(await readFiles([file(1024)], MAX_ATTACHMENT_BYTES - 1024)).toHaveLength(1);
  const [full] = await readFiles([file(MAX_ATTACHMENT_BYTES)], 0);
  expect(full!.data).toHaveLength(Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4);
  await expect(readFiles([file(1025)], MAX_ATTACHMENT_BYTES - 1024)).rejects.toThrow("11 MB");
});
