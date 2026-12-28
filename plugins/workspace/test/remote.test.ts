import { posix } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BeavoryError, type ToolMessage } from "@beavory/core";
import type { ToolExecutionContext } from "@beavory/core/tool";
import type { Sandbox, SandboxFiles } from "@beavory/sandbox";
import { beforeEach, expect, it } from "vitest";
import { createApplyPatch, createEditFile, createReadFile, WorkspacePlugin } from "../src/index.js";

const context = { signal: new AbortController().signal } as ToolExecutionContext;
const patch = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
const ROOT = "/home/user";
const MODIFIED = "2026-12-28T00:00:00.000Z";

/** A small Linux disk: files by resolved path, directories implied by them, and links. */
class Disk implements SandboxFiles {
  readonly files = new Map<string, Buffer>([[`${ROOT}/src/order.ts`, Buffer.from("before\n")], ["/etc/secret", Buffer.from("secret")]]);
  readonly links = new Map([[`${ROOT}/out`, "/etc"], [`${ROOT}/alias.ts`, `${ROOT}/src/order.ts`], [`${ROOT}/lib`, `${ROOT}/src`]]);
  readonly calls: string[] = [];
  failure?: { on: string; error: Error };

  #exists(path: string): boolean {
    return path === ROOT || [...this.files.keys()].some((file) => file === path || file.startsWith(posix.join(path, "/")));
  }
  #resolve(path: string): string {
    let real = "/";
    for (const name of path.split("/").filter(Boolean)) {
      // As the kernel does: .. of something missing is missing.
      if (name === ".." && !this.#exists(real)) return posix.join(real, "missing");
      real = posix.join(real, name);
      real = this.links.get(real) ?? real;
    }
    return real;
  }
  #call(kind: string, path: string): string {
    this.calls.push(`${kind} ${path}`);
    if (this.failure?.on === `${kind} ${path}`) throw this.failure.error;
    return this.#resolve(path);
  }
  async stat(requested: string) {
    const path = this.#call("stat", requested);
    const data = this.files.get(path);
    if (data) return { path, type: "file" as const, size: data.length, modified: MODIFIED };
    return this.#exists(path) ? { path, type: "directory" as const, size: 0, modified: MODIFIED } : undefined;
  }
  async read(requested: string, range?: { offset: number; length: number }) {
    const data = this.files.get(this.#call("read", requested))!;
    await delay(1);
    return new Uint8Array(range ? data.subarray(range.offset, range.offset + range.length) : data);
  }
  async write(requested: string, data: Uint8Array, options?: { create?: boolean }) {
    const path = this.#call(options?.create ? "create" : "write", requested);
    if (options?.create && this.files.has(path)) throw new BeavoryError("EEXIST", "File already exists");
    this.files.set(path, Buffer.from(data));
  }
}

let disk: Disk, sandbox: Sandbox;
const text = (path: string) => disk.files.get(path)?.toString();
const content = async (result: unknown) => ((await result) as { message: ToolMessage }).message.content[0] as { text?: string; data?: any };

beforeEach(() => {
  disk = new Disk();
  sandbox = {
    isolation: "container", location: "remote", root: ROOT, files: disk,
    start: async () => { }, spawn: async () => { throw new Error("not used"); }, close: async () => { },
  };
});

it("reads, edits and creates files in the sandbox, in few calls", async () => {
  const read = createReadFile({ sandbox });
  expect((await content(read.execute({ path: "src/order.ts" }, context))).data).toEqual({ text: "before\n", nextLine: null });
  expect(disk.calls).toEqual([`stat ${ROOT}`, `stat ${ROOT}/src/order.ts`, `read ${ROOT}/src/order.ts`]);
  await createEditFile({ sandbox }).execute({ path: `${ROOT}/src/order.ts`, edits: [{ oldText: "before", newText: "after" }] }, context);
  expect(text(`${ROOT}/src/order.ts`)).toBe("after\n");
  const result = await content(createApplyPatch({ sandbox }).execute({
    patch: patch("*** Update File: lib/order.ts", "@@", "-after", "+patched", "*** Add File: new/deep/a.ts", "+A", "*** Add File: new/deep/A.ts", "+B"),
  }, context));
  expect(result.data).toEqual({ paths: ["lib/order.ts", "new/deep/a.ts", "new/deep/A.ts"] });
  // Names differ by case in a Linux sandbox, also when the host is Windows.
  expect([`${ROOT}/src/order.ts`, `${ROOT}/new/deep/a.ts`, `${ROOT}/new/deep/A.ts`].map(text)).toEqual(["patched\n", "A\n", "B\n"]);
});

it("keeps the tools inside the sandbox's root, also through links, unless confine is off", async () => {
  const read = createReadFile({ sandbox });
  const write = createApplyPatch({ sandbox });
  for (const path of ["/etc/secret", "../../etc/secret", "out/secret"]) {
    await expect(read.execute({ path }, context)).rejects.toMatchObject({ code: "InvalidPath", message: `Path is outside the workspace: ${path}` });
    await expect(write.execute({ patch: patch(`*** Add File: ${path}-new`, "+x") }, context)).rejects.toHaveProperty("code", "InvalidPath");
  }
  expect((await content(createReadFile({ sandbox, confine: false }).execute({ path: "/etc/secret" }, context))).data.text).toBe("secret");
  // As on the host, a file is not reached through a link to it, and neither is a directory or a missing one.
  for (const path of ["alias.ts", "src", "none.ts", "none/../src/order.ts", "src/order.ts/a", "..", "\0"])
    await expect(read.execute({ path }, context)).rejects.toHaveProperty("code", "InvalidPath");
  await expect(write.execute({ patch: patch("*** Add File: src/order.ts", "+x") }, context)).rejects.toMatchObject({ code: "InvalidPatch" });
  await expect(write.execute({ patch: patch("*** Add File: lib/x", "+x", "*** Add File: src/x", "+x") }, context))
    .rejects.toMatchObject({ code: "InvalidPatch", message: expect.stringContaining("same file twice") });
  expect(disk.files.size).toBe(2);
});

it("continues a long file where the last page stopped, for each sandbox on its own", async () => {
  const lines = (word: string) => Buffer.from(Array.from({ length: 60_000 }, (_, index) => `${word} ${index + 1}\n`).join(""));
  disk.files.set(`${ROOT}/log`, lines("one"));
  const read = createReadFile({ sandbox });
  expect((await content(read.execute({ path: "log", startLine: 50_000, limit: 2 }, context))).data).toEqual({ text: "one 50000\none 50001\n", nextLine: 50_002 });
  disk.calls.length = 0;
  expect((await content(read.execute({ path: "log", startLine: 50_002, limit: 1 }, context))).data).toEqual({ text: "one 50002\n", nextLine: 50_003 });
  expect(disk.calls.filter((call) => call.startsWith("read"))).toHaveLength(1);
  // The same path, size and time in another sandbox is another file.
  const other = new Disk();
  other.files.set(`${ROOT}/log`, Buffer.from(lines("one").toString().replace("one 1\n", "one\n1\n")));
  expect((await content(createReadFile({ sandbox: { ...sandbox, files: other } }).execute({ path: "log", startLine: 50_003, limit: 1 }, context))).data.text).toBe("one 50002\n");
  // A character cut between two reads arrives whole.
  disk.files.set(`${ROOT}/wide`, Buffer.from("é\n".repeat(200_000)));
  expect((await content(read.execute({ path: "wide", startLine: 199_999 }, context))).data).toEqual({ text: "é\né\n", nextLine: null });
});

it("runs writes to one sandbox in turn, and reports what a patch wrote before the sandbox failed", async () => {
  const edit = createEditFile({ sandbox });
  const patchTool = createApplyPatch({ sandbox });
  await Promise.all([
    edit.execute({ path: "src/order.ts", edits: [{ oldText: "before", newText: "before 1" }] }, context),
    patchTool.execute({ patch: patch("*** Update File: src/order.ts", "@@", "-before 1", "+before 1 2") }, context),
  ]);
  expect(text(`${ROOT}/src/order.ts`)).toBe("before 1 2\n");
  disk.failure = { on: `create ${ROOT}/b`, error: new BeavoryError("SandboxUnavailable", "Docker is gone") };
  await expect(patchTool.execute({ patch: patch("*** Add File: a", "+a", "*** Add File: b", "+b") }, context)).rejects.toMatchObject({
    code: "PatchWriteFailed", details: { paths: ["a"] }, cause: { code: "SandboxUnavailable", message: "Docker is gone" },
  });
});

it("asks for files on a remote sandbox, and tells its writes apart from a local one's", () => {
  expect(() => new WorkspacePlugin({ sandbox: { ...sandbox, files: undefined } })).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
  expect(new WorkspacePlugin({ sandbox }).configurationId).toBe(JSON.stringify({
    root: ROOT, tools: ["apply_patch", "edit_file"], confined: ["apply_patch", "edit_file"],
    sandbox: { isolation: "container", root: ROOT, location: "remote" },
  }));
});
