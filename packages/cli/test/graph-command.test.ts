import { z } from "zod";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { END, Graph, MemoryGraphStore, append, defineNodeInterruption, last, runGraph, type GraphStore } from "@tessar/graph";
import { Tessar } from "@tessar/server";
import { Agent } from "@tessar/core";
import { ScriptedProvider } from "@tessar/core/testing";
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

const runner = () => import("@tessar/graph");
let directories: string[] = [];
afterEach(async () => { await Promise.all(directories.map((path) => rm(path, { recursive: true, force: true }))); directories = []; });

function setup(graphs: Graph<any, any>[], store: GraphStore = new MemoryGraphStore()) {
  const tessar = new Tessar({ graphs: graphs.map((graph) => ({ graph, store })) });
  const lines: string[] = [];
  const io: GraphIO = { print: (line) => { lines.push(line); }, readFile: (path) => readFile(path, "utf8"), writeFile: (path, text) => writeFile(path, text) };
  const command = (...args: string[]) => graphCommand(tessar, runner, args, io);
  return { tessar, store, lines, io, command };
}
const runIdOf = (lines: string[]) => lines.find((line) => line.startsWith("run "))!.slice(4);

describe("tessar graph", () => {
  it("list prints each graph and its nodes", async () => {
    const { command, lines } = setup([linear(), approvalGraph()]);
    expect(await command("list")).toBe(0);
    expect(lines).toEqual(["linear  a", "approval  ask, done"]);
    const agentsOnly = new Tessar({ agents: [new Agent({ id: "assistant", model: new ScriptedProvider([]) })] });
    const empty: string[] = [];
    await graphCommand(agentsOnly, runner, ["list"], { print: (line) => { empty.push(line); }, readFile: (path) => readFile(path, "utf8"), writeFile });
    expect(empty).toEqual(["No graphs registered."]);
  });

  it("draw prints Mermaid and -o writes it", async () => {
    const graph = approvalGraph();
    const { command, lines } = setup([graph]);
    expect(await command("draw", "approval")).toBe(0);
    expect(lines).toEqual([graph.toMermaid()]);
    const directory = await mkdtemp(join(tmpdir(), "tessar-graph-"));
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
      `Resume with: tessar graph resume approval ${runId} --answer '<json>'`,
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
      code: "GraphRunNotFound", message: expect.stringContaining("Register a persistent GraphStore to resume or list runs from the CLI."),
    });
  });

  it("the in-memory hint survives an error from another copy of @tessar/core", async () => {
    const { tessar, io } = setup([approvalGraph()]);
    // A globally installed CLI loads its own @tessar/core, so the project's errors are not its TessarError.
    const foreign = Object.assign(new Error("Run not found: missing"), { code: "GraphRunNotFound" });
    const loadRunner = async () => ({ ...(await runner()), resumeGraph: async function* () { throw foreign; } });
    await expect(graphCommand(tessar, loadRunner as typeof runner, ["resume", "approval", "missing", "--answer", "{}"], io)).rejects.toMatchObject({
      code: "GraphRunNotFound", message: expect.stringContaining("Register a persistent GraphStore"),
    });
  });

  it("runs filters by status; an unknown status is rejected", async () => {
    const { command, lines } = setup([approvalGraph()]);
    await command("runs", "approval");
    expect(lines).toEqual(["This graph uses MemoryGraphStore, so its runs end with the process. Register a persistent GraphStore to resume or list runs from the CLI."]);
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

  it("a run created with a scope can be listed and resumed", async () => {
    const { command, lines, store, tessar } = setup([approvalGraph()]);
    const { graph } = tessar.getGraph("approval");
    let runId = "";
    for await (const event of runGraph(store, graph as Graph<any, any>, {}, { scope: { userId: "u" } })) if (event.type === "graph.started") runId = event.runId;
    await command("runs", "approval");
    expect(lines[0]).toMatch(new RegExp(`^${runId}  suspended`));
    expect(await command("resume", "approval", runId, "--answer", '{"ok":true}')).toBe(0);
  });

  it("an aborted run is stored cancelled and rejects", async () => {
    const graph = new Graph({ id: "waits", state: { v: last(z.number().optional()) } })
      .node("a", (_state, ctx) => new Promise((_resolve, reject) => {
        if (ctx.signal.aborted) reject(ctx.signal.reason);
        ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason));
      }))
      .edge("a", END).start("a");
    const { tessar, store, lines, io } = setup([graph]);
    const controller = new AbortController();
    const print = (line: string) => { lines.push(line); if (line.startsWith("step 0")) controller.abort(new Error("interrupted")); };
    await expect(graphCommand(tessar, runner, ["run", "waits", "--input", "{}"], { ...io, print, signal: controller.signal })).rejects.toThrow("interrupted");
    expect((await store.list({ graphId: "waits" })).items[0]).toMatchObject({ status: "cancelled" });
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
    const directory = await mkdtemp(join(tmpdir(), "tessar-graph-"));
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
      code: "InvalidArguments", message: expect.stringMatching(/--bogus[\s\S]*Usage: tessar graph run/),
    }));
  });

  it("arguments are checked without a project", () => {
    expect(() => parseGraphCommand([])).toThrow(expect.objectContaining({ code: "InvalidArguments", message: expect.stringContaining("Usage: tessar graph list") }));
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
    const { tessar, store, io } = setup([linear()]);
    const controller = new AbortController();
    controller.abort(new Error("Stopped by SIGINT"));
    await expect(graphCommand(tessar, runner, ["run", "linear", "--input", "{}"], { ...io, signal: controller.signal })).rejects.toThrow("Stopped by SIGINT");
    expect((await store.list({ graphId: "linear" })).items).toEqual([]);
  });

  it("only the CLI's own module names map to project packages", () => {
    expect(projectSpecifier("tessar:graph")).toBe("@tessar/graph");
    expect(projectSpecifier("constructor")).toBeUndefined();
    expect(projectSpecifier("toString")).toBeUndefined();
  });

  it("an unknown graph or subcommand is an error", async () => {
    const { command } = setup([linear()]);
    await expect(command("run", "nope", "--input", "{}")).rejects.toMatchObject({ code: "GraphNotFound" });
    await expect(command("explode")).rejects.toMatchObject({ code: "InvalidArguments" });
  });
});
