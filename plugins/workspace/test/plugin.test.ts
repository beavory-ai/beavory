import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { PluginContext } from "@beavory/core";
import { MockRuntime } from "../../../packages/core/src/testing/mock-runtime.js";
import type { Tool, ToolExecutionContext } from "@beavory/core/tool";
import type { Sandbox } from "@beavory/sandbox";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createReadFile, WorkspacePlugin } from "../src/index.js";

const temporaryRoot = resolve(tmpdir());
const context = { signal: new AbortController().signal } as ToolExecutionContext;
const invalid = expect.objectContaining({ code: "InvalidConfiguration" });
let directory: string, root: string, outside: string;

beforeEach(async () => {
  directory = await mkdtemp(join(temporaryRoot, "beavory-plugin-"));
  root = join(directory, "root");
  outside = join(directory, "outside");
  await mkdir(root);
  await mkdir(outside);
  await writeFile(join(root, "a.txt"), "inside");
  await writeFile(join(outside, "secret.txt"), "secret");
});

afterEach(async () => {
  expect(resolve(directory, "..")).toBe(temporaryRoot);
  await rm(directory, { recursive: true, force: true });
});

function fakeSandbox(overrides: Partial<Sandbox> = {}): Sandbox {
  return {
    isolation: "container",
    location: "local",
    root: "/workspace",
    hostRoot: root,
    start: vi.fn(async () => { }),
    spawn: vi.fn(async () => { throw new Error("not used"); }),
    close: vi.fn(async () => { }),
    ...overrides,
  };
}

async function registered(plugin: WorkspacePlugin): Promise<Map<string, Tool>> {
  const tools = new Map<string, Tool>();
  await plugin.setup({
    tools: { register: (tool: Tool) => tools.set(tool.name, tool) },
    hook: () => { },
    defer: () => { },
  } as unknown as PluginContext);
  return tools;
}

const text = async (tool: Tool | undefined, input: object) =>
  (((await tool!.execute(input, context)) as unknown as { message: { content: unknown } }).message.content as { type: string; data?: { text: string }; text?: string }[])[0];

it("registers every tool by default and drops the command tools with exec_command: false", async () => {
  expect([...(await registered(new WorkspacePlugin({ root }))).keys()])
    .toEqual(["apply_patch", "edit_file", "read_file", "exec_command", "stop_command", "command_output"]);
  expect([...(await registered(new WorkspacePlugin({ root, tools: { exec_command: false } }))).keys()])
    .toEqual(["apply_patch", "edit_file", "read_file"]);
});

it("needs exactly one of root or sandbox", () => {
  expect(() => new WorkspacePlugin({ root })).not.toThrow();
  expect(() => new WorkspacePlugin({ root, sandbox: fakeSandbox() })).toThrow(invalid);
  expect(() => new WorkspacePlugin({})).toThrow(invalid);
  // The 0.2 positional root.
  expect(() => new WorkspacePlugin(root as never)).toThrow(invalid);
  expect(() => new WorkspacePlugin({ root, tools: { exec_command: "yes" as never } })).toThrow(invalid);
  expect(() => new WorkspacePlugin({ sandbox: { ...fakeSandbox(), start: undefined } as never })).toThrow(invalid);
  expect(() => new WorkspacePlugin({ root, tools: { exec_command: { sandbox: true } as never } }))
    .toThrow(expect.objectContaining({ code: "InvalidConfiguration", message: expect.stringContaining("LocalSandbox") }));
});

it("takes true, false or an options object for exec_command", () => {
  for (const exec_command of [null, 5, [], "yes"])
    expect(() => new WorkspacePlugin({ root, tools: { exec_command: exec_command as never } })).toThrow(expect.objectContaining({
      code: "InvalidConfiguration",
      message: "tools.exec_command must be true, false or an options object",
    }));
  for (const exec_command of [true, false, {}, undefined])
    expect(() => new WorkspacePlugin({ root, tools: { exec_command } })).not.toThrow();
});

it("rejects a sandbox whose files it cannot reach", () => {
  for (const overrides of [{ location: "remote" }, { location: "elsewhere" }, { hostRoot: undefined }]) {
    const sandbox = fakeSandbox(overrides as Partial<Sandbox>);
    expect(() => new WorkspacePlugin({ sandbox })).toThrow(invalid);
    expect(() => createReadFile({ sandbox })).toThrow(invalid);
  }
});

it("keeps the 0.2 configuration identity for a root and adds the boundary for a sandbox", () => {
  expect(new WorkspacePlugin({ root }).configurationId)
    .toBe(JSON.stringify({ root: resolve(root), tools: ["apply_patch", "edit_file"] }));
  expect(new WorkspacePlugin({ sandbox: fakeSandbox() }).configurationId).toBe(JSON.stringify({
    root: resolve(root),
    tools: ["apply_patch", "edit_file"],
    confined: ["apply_patch", "edit_file"],
    sandbox: { isolation: "container", root: "/workspace" },
  }));
});

it("starts the sandbox in setup and never closes it", async () => {
  const sandbox = fakeSandbox();
  await registered(new WorkspacePlugin({ sandbox }));
  expect(sandbox.start).toHaveBeenCalledOnce();
  expect(sandbox.close).not.toHaveBeenCalled();
});

it("confines the file tools by default with a sandbox", async () => {
  const path = join(outside, "secret.txt");
  const confined = await registered(new WorkspacePlugin({ sandbox: fakeSandbox() }));
  await expect(confined.get("read_file")!.execute({ path }, context)).rejects.toHaveProperty("code", "InvalidPath");
  const open = await registered(new WorkspacePlugin({ sandbox: fakeSandbox(), tools: { read_file: { confine: false } } }));
  expect(await text(open.get("read_file"), { path })).toEqual({ type: "data", data: { text: "secret", nextLine: null } });
});

it("accepts sandbox and host paths and reports sandbox paths", async () => {
  const tools = await registered(new WorkspacePlugin({ sandbox: fakeSandbox() }));
  const read = tools.get("read_file");
  for (const path of ["/workspace/a.txt", join(root, "a.txt"), "a.txt"])
    expect(await text(read, { path })).toEqual({ type: "data", data: { text: "inside", nextLine: null } });
  const edit = tools.get("edit_file");
  expect(await text(edit, { path: join(root, "a.txt"), edits: [{ oldText: "inside", newText: "one" }] }))
    .toEqual({ type: "text", text: "Edited /workspace/a.txt" });
  expect(await text(edit, { path: "/workspace/a.txt", edits: [{ oldText: "one", newText: "two" }] }))
    .toEqual({ type: "text", text: "Edited /workspace/a.txt" });
  const patch = ["*** Begin Patch", "*** Add File: /workspace/b.txt", "+new", "*** End Patch"].join("\n");
  expect(await text(tools.get("apply_patch"), { patch })).toEqual({ type: "data", data: { paths: ["/workspace/b.txt"] } });
  expect(await readFile(join(root, "a.txt"), "utf8")).toBe("two");
  expect(await readFile(join(root, "b.txt"), "utf8")).toBe("new\n");
  for (const path of ["/workspace/missing.txt", join(root, "missing.txt")])
    await expect(read!.execute({ path }, context)).rejects.toThrow("Expected an existing regular file: /workspace/missing.txt");
  // A sandbox path cannot climb out of root.
  await expect(read!.execute({ path: "/workspace/../outside/secret.txt" }, context))
    .rejects.toHaveProperty("code", "InvalidPath");
});

it("still needs a sandbox for a confined file tool beside exec_command", () => {
  for (const name of ["read_file", "edit_file", "apply_patch"] as const)
    expect(() => new WorkspacePlugin({ root, tools: { [name]: { confine: true } } }))
      .toThrow(expect.objectContaining({ code: "InvalidConfiguration", message: expect.stringContaining("sandbox") }));
  expect(() => new WorkspacePlugin({ root, tools: { read_file: { confine: true }, exec_command: false } })).not.toThrow();
});

it("fails Controller initialization with the sandbox's start error and registers no tools", async () => {
  const failure = new Error("engine unreachable");
  const sandbox = fakeSandbox({ start: vi.fn(async () => { throw failure; }) });
  await expect(MockRuntime.create({ plugins: [new WorkspacePlugin({ sandbox })] })).rejects.toBe(failure);
  await expect(registered(new WorkspacePlugin({ sandbox }))).rejects.toBe(failure);
  const tools: Tool[] = [];
  await new WorkspacePlugin({ sandbox }).setup({
    tools: { register: (tool: Tool) => tools.push(tool) }, hook: () => { }, defer: () => { },
  } as unknown as PluginContext).catch(() => { });
  expect(tools).toEqual([]);
});

it("translates sandbox paths against the resolved host root", async () => {
  const tools = await registered(new WorkspacePlugin({ sandbox: fakeSandbox({ hostRoot: relative(process.cwd(), root) }) }));
  expect(await text(tools.get("read_file"), { path: "/workspace/a.txt" })).toEqual({ type: "data", data: { text: "inside", nextLine: null } });
});

it("rewrites only patch file headers, not added text that looks like one", async () => {
  const tools = await registered(new WorkspacePlugin({ sandbox: fakeSandbox() }));
  for (const separator of ["\r", "\u2028", "\u2029"]) {
    const body = `x${separator}*** Add File: /workspace/z`;
    const patch = ["*** Begin Patch", "*** Add File: /workspace/c.txt", `+${body}`, "*** End Patch"].join("\n");
    await tools.get("apply_patch")!.execute({ patch }, context);
    expect(await readFile(join(root, "c.txt"), "utf8")).toBe(`${body}\n`);
    await rm(join(root, "c.txt"));
  }
});
