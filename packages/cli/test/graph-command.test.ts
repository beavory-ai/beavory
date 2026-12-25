import { z } from "zod";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { END, Graph, MemoryGraphStore, append, defineNodeInterruption, last, type GraphStore } from "@beavory/graph";
import { Beavory, type ServerGraph } from "@beavory/server";
import { Agent } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { graphCommand, parseGraphCommand, type GraphIO } from "../src/graph/command.js";
import { projectSpecifier } from "../src/development/project.js";

const approval = defineNodeInterruption({
  id: "approve", version: 1,
  payloadSchema: z.object({ amount: z.number().optional(), who: z.string().optional() }),
  responseSchema: z.object({ ok: z.boolean() }),
  resolve: (answer) => ({ approved: answer.ok }),
});
const linear = () => new Graph({ id: "linear", state: { v: last(z.number().optional()) } })
  .node("a", () => ({ v: 1 })).edge("a", END).start("a");
const approvalGraph = () => new Graph({ id: "approval", state: { approved: last(z.boolean().optional()), log: append(z.string()) } })
  .node("ask", (_state, ctx) => ctx.suspend(approval, { amount: 5 }))
  .node("done", (state) => ({ log: state.approved ? "yes" : "no" }))
  .edge("ask", "done").edge("done", END).interruption(approval).start("ask");
const twoAsks = () => new Graph({ id: "two", state: { approved: append(z.boolean()) } })
  .node("a", (_state, ctx) => ctx.suspend(approval, { who: "a" }))
  .node("b", (_state, ctx) => ctx.suspend(approval, { who: "b" }))
  .edge("a", END).edge("b", END).interruption(approval).start(["a", "b"]);

const runner = () => import("@beavory/graph");
let directories: string[] = [];
afterEach(async () => { await Promise.all(directories.map((path) => rm(path, { recursive: true, force: true }))); directories = []; });

function setup(graphs: ServerGraph[], store: GraphStore = new MemoryGraphStore()) {
  const beavory = new Beavory({ graphs: graphs.map((graph) => ({ graph, store })) });
  const lines: string[] = [];
  const io: GraphIO = { print: (line) => { lines.push(line); }, readFile: (path) => readFile(path, "utf8"), writeFile: (path, text) => writeFile(path, text) };
  const command = (...args: string[]) => graphCommand(beavory, runner, args, io);
  return { beavory, store, lines, io, command };
}
const runIdOf = (lines: string[]) => lines.find((line) => line.startsWith("run "))!.slice(4);

describe("beavory graph", () => {
  it("list prints each graph and its nodes", async () => {
    const { command, lines } = setup([linear(), approvalGraph()]);
    expect(await command("list")).toBe(0);
    expect(lines).toEqual(["linear  a", "approval  ask, done"]);
    const agentsOnly = new Beavory({ agents: [new Agent({ id: "assistant", model: new MockModel([]) })] });
    const empty: string[] = [];
    await graphCommand(agentsOnly, runner, ["list"], { print: (line) => { empty.push(line); }, readFile: (path) => readFile(path, "utf8"), writeFile });
    expect(empty).toEqual(["No graphs registered."]);
  });

  it("draw prints Mermaid and -o writes it", async () => {
    const graph = approvalGraph();
    const { command, lines } = setup([graph]);
    expect(await command("draw", "approval")).toBe(0);
    expect(lines).toEqual([graph.toMermaid()]);
    const directory = await mkdtemp(join(tmpdir(), "beavory-graph-"));
    directories.push(directory);
    const file = join(directory, "approval.mmd");
    lines.length = 0;
    await command("draw", "approval", "-o", file);
    expect(await readFile(file, "utf8")).toBe(graph.toMermaid());
    expect(lines).toEqual(["Wrote " + file]);
  });

  it("run prints live events and the final state", async () => {
    const { command, lines } = setup([linear()]);
    expect(await command("run", "linear", "--input", "{}")).toBe(0);
    expect(lines).toEqual([`run ${runIdOf(lines)}`, "step 0: a", "  a done", "completed", JSON.stringify({ v: 1 }, null, 2)]);
  });

  it("run with invalid input exits through an error and stores no run", async () => {
    const graph = new Graph({ id: "typed", state: { v: last(z.number().optional()) } }).node("a", () => ({ v: 1 })).edge("a", END).start("a");
    const { command, store } = setup([graph]);
    await expect(command("run", "typed", "--input", '{"bad":true}')).rejects.toMatchObject({ code: "InvalidData", details: { target: "input" } });
    await expect(command("run", "typed", "--input", "{nope")).rejects.toMatchObject({ code: "InvalidArguments", message: "--input must be JSON" });
    expect((await store.list({ graphId: "typed" })).items).toEqual([]);
  });

  it("a failed run exits 1 and prints its error code", async () => {
    const graph = new Graph({ id: "boom", state: { v: last(z.number().optional()) } }).node("a", () => { throw new Error("secret"); }).edge("a", END).start("a");
    const { command, lines } = setup([graph]);
    expect(await command("run", "boom", "--input", "{}")).toBe(1);
    expect(lines.at(-1)).toMatch(/^failed: GraphNodeFailed: /);
  });

  it("a suspended run prints its id, interrupts and the resume command", async () => {
    const { command, lines } = setup([approvalGraph()]);
    expect(await command("run", "approval", "--input", "{}")).toBe(0);
    const runId = runIdOf(lines);
    expect(lines.slice(-3)).toEqual([
      `suspended ${runId}`, `  0:ask  ${JSON.stringify({ amount: 5 })}`,
      `Resume with: beavory graph resume approval ${runId} --answer '<json>'`,
    ]);
  });

  it("resume answers the single interrupt", async () => {
    const { command, lines } = setup([approvalGraph()]);
    await command("run", "approval", "--input", "{}");
    const runId = runIdOf(lines);
    lines.length = 0;
    await expect(command("resume", "approval", runId, "--answer", '{"ok":true}', "--interrupt", "0:other")).rejects.toMatchObject({
      code: "InvalidArguments", message: "No pending interrupt 0:other; the run waits on 0:ask",
    });
    expect(await command("resume", "approval", runId, "--answer", '{"ok":true}', "--interrupt", "0:ask")).toBe(0);
    expect(lines.at(-2)).toBe("completed");
    expect(JSON.parse(lines.at(-1)!)).toEqual({ approved: true, log: ["yes"] });
  });

  it("several interrupts need one keyed object; --interrupt only names the single pending interrupt", async () => {
    const { command, lines, store } = setup([twoAsks()]);
    await command("run", "two", "--input", "{}");
    const runId = runIdOf(lines);
    await expect(command("resume", "two", runId, "--answer", '{"ok":true}')).rejects.toMatchObject({
      code: "InvalidArguments", message: "This run has several interrupts (0:a, 0:b): answer them all with one object keyed by interrupt id",
    });
    await expect(command("resume", "two", runId, "--answer", '{"ok":true}', "--interrupt", "0:a")).rejects.toMatchObject({
      code: "InvalidArguments",
      message: "This run has several interrupts (0:a, 0:b) and a resume answers them all: drop --interrupt and pass one --answer object keyed by interrupt id",
    });
    expect((await store.get("two", runId))!.status).toBe("suspended");
    expect(await command("resume", "two", runId, "--answer", '{"0:a":{"ok":true},"0:b":{"ok":false}}')).toBe(0);
    expect((await store.get("two", runId))!.status).toBe("completed");
  });

  it("resume of an unknown run explains the in-memory store", async () => {
    const { command } = setup([approvalGraph()]);
    await expect(command("resume", "approval", "missing", "--answer", "{}")).rejects.toMatchObject({
      code: "GraphRunNotFound", message: expect.stringContaining("Register a persistent GraphStore to resume, recover or list runs from the CLI."),
    });
  });

  it("recover continues a crashed run after its lease expired and prints like run", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      let a = 0;
      const graph = new Graph({ id: "chain", state: { log: append(z.string()) } })
        .node("a", () => { a++; return { log: "a" }; }).node("b", () => ({ log: "b" })).edge("a", "b").edge("b", END).start("a");
      const { command, lines, store } = setup([graph]);
      // A process that stored step 0 and then died, without finishing the run.
      const events = graph.stream({}, { store, runId: "r1" });
      let result: IteratorResult<{ type: string }, void>;
      do result = await events.next(); while (!result.done && result.value.type !== "step.end");
      await expect(command("recover", "chain", "r1")).rejects.toMatchObject({ code: "GraphRunConflict" });
      vi.setSystemTime(Date.now() + 300_001);
      expect(await command("recover", "chain", "r1")).toBe(0);
      expect(lines).toEqual(["run r1", "step 1: b", "  b done", "completed", JSON.stringify({ log: ["a", "b"] }, null, 2)]);
      expect(a).toBe(1);
    } finally { vi.useRealTimers(); }
  });

  it("recover takes a graph id and a run id, and explains the in-memory store for an unknown run", async () => {
    const { command } = setup([linear()]);
    for (const args of [["recover", "linear"], ["recover", "linear", "r1", "r2"], ["recover", "linear", "r1", "--answer", "{}"]])
      await expect(command(...args)).rejects.toMatchObject({ code: "InvalidArguments", message: expect.stringContaining("Usage: beavory graph recover <graphId> <runId>") });
    await expect(command("recover", "linear", "missing")).rejects.toMatchObject({
      code: "GraphRunNotFound", message: expect.stringContaining("Register a persistent GraphStore"),
    });
  });

  it("the in-memory hint survives an error from another copy of @beavory/core", async () => {
    // A globally installed CLI loads its own @beavory/core, so the project's errors are not its BeavoryError.
    const foreign = Object.assign(new Error("Run not found: missing"), { code: "GraphRunNotFound" });
    class ForeignStore extends MemoryGraphStore {
      override async get(): ReturnType<MemoryGraphStore["get"]> { throw foreign; }
    }
    const { beavory, io } = setup([approvalGraph()], new ForeignStore());
    await expect(graphCommand(beavory, runner, ["resume", "approval", "missing", "--answer", "{}"], io)).rejects.toMatchObject({
      code: "GraphRunNotFound", message: expect.stringContaining("Register a persistent GraphStore"),
    });
  });

  it("runs filters by status; an unknown status is rejected", async () => {
    const { command, lines } = setup([approvalGraph()]);
    await command("runs", "approval");
    expect(lines).toEqual(["This graph uses MemoryGraphStore, so its runs end with the process. Register a persistent GraphStore to resume, recover or list runs from the CLI."]);
    await command("run", "approval", "--input", "{}");
    const first = runIdOf(lines);
    await command("run", "approval", "--input", "{}");
    await command("resume", "approval", first, "--answer", '{"ok":false}');
    lines.length = 0;
    expect(await command("runs", "approval", "--status", "completed")).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(new RegExp(`^${first}  completed  \\S+$`));
    await expect(command("runs", "approval", "--status", "done")).rejects.toMatchObject({ code: "InvalidArguments" });
  });

  it("runs pages newest created first with --limit and --cursor", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const graph = linear();
      const { command, lines, store } = setup([graph]);
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) {
        vi.setSystemTime(Date.UTC(2026, 0, 1, 0, 0, i));
        ids.push((await graph.run({}, { store })).runId);
      }
      expect(await command("runs", "linear", "--limit", "2")).toBe(0);
      expect(lines.slice(0, 2).map((line) => line.split("  ")[0])).toEqual([ids[4], ids[3]]);
      expect(lines[0]).toMatch(/^\S+  completed  2026-01-01T00:00:04\.000Z$/);
      const cursor = lines[2]!.replace("Next cursor: ", "");
      expect(lines).toHaveLength(3);
      lines.length = 0;
      await command("runs", "linear", "--limit", "10", "--cursor", cursor);
      expect(lines.map((line) => line.split("  ")[0])).toEqual([ids[2], ids[1], ids[0]]);
      lines.length = 0;
      await expect(command("runs", "linear", "--cursor", "bad")).rejects.toMatchObject({ code: "InvalidCursor" });
    } finally { vi.useRealTimers(); }
  });

  it("runs rejects a --limit that is not a positive integer and passes range errors to the store", async () => {
    const { command } = setup([linear()]);
    await expect(command("runs", "linear", "--cursor", "")).rejects.toMatchObject({ code: "InvalidArguments", message: expect.stringContaining("[--cursor <cursor>]") });
    for (const limit of ["0", "-1", "1.5", "x", "01"])
      await expect(command("runs", "linear", "--limit", limit)).rejects.toMatchObject({ code: "InvalidArguments", message: expect.stringContaining("[--cursor <cursor>]") });
    await expect(command("runs", "linear", "--limit", "201")).rejects.toThrow("Page limit must be 1..200");
  });

  it("a run created with a scope can be listed and resumed", async () => {
    const graph = approvalGraph();
    const { command, lines, store } = setup([graph]);
    const { runId } = await graph.run({}, { store, scope: { userId: "u" } });
    await command("runs", "approval");
    expect(lines[0]).toMatch(new RegExp(`^${runId}  suspended`));
    expect(await command("resume", "approval", runId, "--answer", '{"ok":true}')).toBe(0);
  });

  it("an aborted run is stored cancelled and exits 1", async () => {
    const graph = new Graph({ id: "waits", state: { v: last(z.number().optional()) } })
      .node("a", (_state, ctx) => new Promise((_resolve, reject) => {
        if (ctx.signal.aborted) reject(ctx.signal.reason);
        ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason));
      }))
      .edge("a", END).start("a");
    const { beavory, store, lines, io } = setup([graph]);
    const controller = new AbortController();
    const print = (line: string) => { lines.push(line); if (line.startsWith("step 0")) controller.abort("interrupted"); };
    expect(await graphCommand(beavory, runner, ["run", "waits", "--input", "{}"], { ...io, print, signal: controller.signal })).toBe(1);
    // A cancelled run has a reason and no error, as an Agent's.
    expect(lines.at(-1)).toBe("cancelled: interrupted");
    expect((await store.list({ graphId: "waits" })).items[0]).toMatchObject({ status: "cancelled", reason: "interrupted" });
  });

  it("a run that reaches the step limit is stopped, exits 1 and is listed by --status stopped", async () => {
    const graph = new Graph({ id: "loop", state: { v: last(z.number().optional()) } }).node("a", () => ({ v: 1 })).edge("a", "a").start("a");
    const { command, lines } = setup([graph]);
    expect(await command("run", "loop", "--input", "{}")).toBe(1);
    expect(lines.at(-1)).toBe("stopped: GraphStepLimit");
    lines.length = 0;
    expect(await command("runs", "loop", "--status", "stopped")).toBe(0);
    expect(lines[0]).toMatch(/^\S+  stopped  /);
  });

  it("a node progress value that is not JSON fails the run with InvalidData", async () => {
    const graph = new Graph({ id: "big", state: { v: last(z.number().optional()) } })
      .node("a", (_state, ctx) => { ctx.progress({ n: 1n } as never); return { v: 1 }; }).edge("a", END).start("a");
    const { command, lines } = setup([graph]);
    expect(await command("run", "big", "--input", "{}")).toBe(1);
    expect(lines.at(-1)).toMatch(/^failed: InvalidData: /);
  });

  it("--input and --input-file are exclusive and the file is read as JSON", async () => {
    const { command, lines } = setup([linear()]);
    const directory = await mkdtemp(join(tmpdir(), "beavory-graph-"));
    directories.push(directory);
    const file = join(directory, "input.json");
    await writeFile(file, "{}");
    expect(await command("run", "linear", "--input-file", file)).toBe(0);
    expect(lines).toContain("completed");
    await expect(command("run", "linear", "--input", "{}", "--input-file", file)).rejects.toMatchObject({ code: "InvalidArguments" });
    await expect(command("run", "linear")).rejects.toMatchObject({ code: "InvalidArguments" });
  });

  it("argument errors keep the specific parser message with the usage", () => {
    expect(() => parseGraphCommand(["run", "linear", "--bogus"])).toThrow(expect.objectContaining({
      code: "InvalidArguments", message: expect.stringMatching(/--bogus[\s\S]*Usage: beavory graph run/),
    }));
  });

  it("arguments are checked without a project", () => {
    expect(() => parseGraphCommand([])).toThrow(expect.objectContaining({ code: "InvalidArguments", message: expect.stringContaining("Usage: beavory graph list") }));
    expect(() => parseGraphCommand(["runs", "g", "--status", "done"])).toThrow(expect.objectContaining({ code: "InvalidArguments" }));
    expect(parseGraphCommand(["run", "g", "--input", "{}"])).toMatchObject({ subcommand: "run", positionals: ["g"] });
  });

  it("a keyed answer for a single interrupt is not wrapped again", async () => {
    const { command, lines } = setup([approvalGraph()]);
    await command("run", "approval", "--input", "{}");
    const runId = runIdOf(lines);
    expect(await command("resume", "approval", runId, "--answer", '{"0:ask":{"ok":true}}')).toBe(0);
    expect(JSON.parse(lines.at(-1)!)).toEqual({ approved: true, log: ["yes"] });
  });

  it("a command stopped before it starts creates no run", async () => {
    const { beavory, store, io } = setup([linear()]);
    const controller = new AbortController();
    controller.abort("Stopped by SIGINT");
    await expect(graphCommand(beavory, runner, ["run", "linear", "--input", "{}"], { ...io, signal: controller.signal })).rejects.toBe("Stopped by SIGINT");
    expect((await store.list({ graphId: "linear" })).items).toEqual([]);
  });

  it("only the CLI's own module names map to project packages", () => {
    expect(projectSpecifier("beavory:graph")).toBe("@beavory/graph");
    expect(projectSpecifier("constructor")).toBeUndefined();
    expect(projectSpecifier("toString")).toBeUndefined();
  });

  it("an unknown graph or subcommand is an error", async () => {
    const { command } = setup([linear()]);
    await expect(command("run", "nope", "--input", "{}")).rejects.toMatchObject({ code: "GraphNotFound" });
    await expect(command("explode")).rejects.toMatchObject({ code: "InvalidArguments" });
  });
});
