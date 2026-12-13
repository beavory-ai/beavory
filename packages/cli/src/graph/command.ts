import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import type * as GraphPackage from "@tessar/graph";
import type { Graph, GraphRun, GraphRunnerEvent, GraphStore } from "@tessar/graph";
import type { Tessar } from "@tessar/server";
import { CLI_ERROR_CODE, TessarCLIError } from "../errors.js";

export type GraphRunner = Pick<typeof GraphPackage, "runGraph" | "resumeGraph" | "MemoryGraphStore">;
export interface GraphIO {
  print(line: string): void;
  readFile(path: string): Promise<string>;
  writeFile(path: string, text: string): Promise<void>;
  signal?: AbortSignal;
}

const SUBCOMMAND = { LIST: "list", RUN: "run", RESUME: "resume", RUNS: "runs", DRAW: "draw" } as const;
const USAGE = {
  [SUBCOMMAND.LIST]: "Usage: tessar graph list",
  [SUBCOMMAND.RUN]: "Usage: tessar graph run <graphId> --input <json> [--input-file <path>]",
  [SUBCOMMAND.RESUME]: "Usage: tessar graph resume <graphId> <runId> --answer <json> [--interrupt <id>]",
  [SUBCOMMAND.RUNS]: "Usage: tessar graph runs <graphId> [--status <status>]",
  [SUBCOMMAND.DRAW]: "Usage: tessar graph draw <graphId> [-o <file>]",
} as const;
const RUN_STATUSES: readonly string[] = ["running", "suspended", "completed", "failed", "cancelled"];
const RUN_NOT_FOUND = "GraphRunNotFound";
const MEMORY_STORE_HINT = "This graph uses MemoryGraphStore, so its runs end with the process. Register a persistent GraphStore to resume or list runs from the CLI.";
const FAILED_EXIT_CODE = 1;

const usage = (message: string): never => { throw new TessarCLIError(CLI_ERROR_CODE.INVALID_ARGUMENTS, message); };
function json(text: string, option: string): unknown {
  try { return JSON.parse(text); }
  catch { return usage(`${option} must be JSON`); }
}
function printable(value: unknown): string {
  try { return JSON.stringify(value) ?? String(value); }
  catch { return String(value); }
}

/** Runs one `tessar graph` command; resolves to the process exit code. Usage and domain errors are thrown. */
export async function graphCommand(tessar: Tessar, loadRunner: () => Promise<GraphRunner>, args: readonly string[], io: GraphIO): Promise<number> {
  const [subcommand, ...rest] = args;
  const parse = (options: ParseArgsOptionsConfig, count: number, name: keyof typeof USAGE) => {
    let parsed;
    try { parsed = parseArgs({ args: rest, allowPositionals: true, strict: true, options }); }
    catch { return usage(USAGE[name]); }
    if (parsed.positionals.length !== count) usage(USAGE[name]);
    return parsed as { positionals: string[]; values: Record<string, string | undefined> };
  };
  const registration = (id: string) => {
    const { graph, store } = tessar.getGraph(id);
    return { graph: graph as unknown as Graph<any, any>, store: store as unknown as GraphStore };
  };
  const notFound = async (store: GraphStore, error: unknown): Promise<never> => {
    const { MemoryGraphStore } = await loadRunner();
    // Checked by code: a globally installed CLI has its own @tessar/core, so the project's errors are not its TessarError.
    if ((error as { code?: unknown } | null)?.code === RUN_NOT_FOUND && store instanceof MemoryGraphStore)
      throw new TessarCLIError(RUN_NOT_FOUND, `${(error as Error).message}. ${MEMORY_STORE_HINT}`, { cause: error });
    throw error;
  };
  const follow = async (graphId: string, events: AsyncIterable<GraphRunnerEvent<unknown>>): Promise<number> => {
    let runId = "";
    for await (const event of events) {
      if (event.type === "run.start") { runId = event.runId; io.print(`run ${runId}`); }
      else if (event.type === "step.start") io.print(`step ${event.step}: ${event.nodes.join(", ")}`);
      else if (event.type === "node.event") io.print(`  ${event.node} event ${printable(event.data)}`);
      else if (event.type === "node.end") io.print(`  ${event.node} done`);
      else if (event.type === "graph.completed") { io.print("completed"); io.print(JSON.stringify(event.result.state, null, 2)); }
      else if (event.type === "graph.suspended") {
        io.print(`suspended ${runId}`);
        for (const interrupt of event.result.interrupts) io.print(`  ${interrupt.id}  ${printable(interrupt.payload)}`);
        io.print(`Resume with: tessar graph resume ${graphId} ${runId} --answer '<json>'`);
      } else if (event.type === "graph.failed") {
        io.print(`failed: ${event.error.code}: ${event.error.message}`);
        return FAILED_EXIT_CODE;
      }
    }
    return 0;
  };

  if (subcommand === SUBCOMMAND.LIST) {
    parse({}, 0, SUBCOMMAND.LIST);
    const graphs = tessar.listGraphs();
    if (!graphs.length) io.print("No graphs registered.");
    for (const { graph } of graphs) io.print(`${graph.id}  ${graph.describe().nodes.join(", ")}`);
    return 0;
  }
  if (subcommand === SUBCOMMAND.DRAW) {
    const { positionals: [graphId], values } = parse({ output: { type: "string", short: "o" } }, 1, SUBCOMMAND.DRAW);
    const { mermaid } = tessar.getGraph(graphId!).graph.describe();
    if (values.output === undefined) io.print(mermaid);
    else { await io.writeFile(values.output, mermaid); io.print("Wrote " + values.output); }
    return 0;
  }
  if (subcommand === SUBCOMMAND.RUN) {
    const { positionals: [graphId], values } = parse({ input: { type: "string" }, "input-file": { type: "string" } }, 1, SUBCOMMAND.RUN);
    if ((values.input === undefined) === (values["input-file"] === undefined)) usage("Pass exactly one of --input or --input-file");
    const input = values.input !== undefined ? json(values.input, "--input") : json(await io.readFile(values["input-file"]!), "--input-file");
    const { graph, store } = registration(graphId!);
    const { runGraph } = await loadRunner();
    return follow(graphId!, runGraph(store, graph, input, { signal: io.signal }));
  }
  if (subcommand === SUBCOMMAND.RESUME) {
    const { positionals: [graphId, runId], values } = parse({ answer: { type: "string" }, interrupt: { type: "string" } }, 2, SUBCOMMAND.RESUME);
    if (values.answer === undefined) usage(USAGE[SUBCOMMAND.RESUME]);
    const answer = json(values.answer!, "--answer");
    const { graph, store } = registration(graphId!);
    const run = await store.get(graph.id, runId!);
    // A missing run is reported by resumeGraph itself, so the error code and message stay the store's.
    const answers = run ? resolveAnswers(run.interrupts.map(({ id }) => id), answer, values.interrupt) : {};
    const { resumeGraph } = await loadRunner();
    return follow(graphId!, resumeGraph(store, graph, runId!, answers, { signal: io.signal })).catch((error: unknown) => notFound(store, error));
  }
  if (subcommand === SUBCOMMAND.RUNS) {
    const { positionals: [graphId], values } = parse({ status: { type: "string" } }, 1, SUBCOMMAND.RUNS);
    if (values.status !== undefined && !RUN_STATUSES.includes(values.status)) usage(`--status must be one of ${RUN_STATUSES.join(", ")}`);
    const { graph, store } = registration(graphId!);
    const page = await store.list({ graphId: graph.id, ...(values.status ? { status: values.status as GraphRun["status"] } : {}) });
    if (!page.items.length) {
      const { MemoryGraphStore } = await loadRunner();
      io.print(store instanceof MemoryGraphStore && values.status === undefined ? MEMORY_STORE_HINT : "No runs.");
    }
    for (const run of page.items) io.print(`${run.runId}  ${run.status}  ${run.updatedAt}`);
    if (page.nextCursor) io.print("More runs not shown.");
    return 0;
  }
  return usage(`Unknown graph command: ${subcommand ?? ""}. Run tessar --help.`);
}

/** One answer goes to the named or the only interrupt. Every pending interrupt must be answered, so several take one keyed object. */
function resolveAnswers(pending: readonly string[], answer: unknown, interrupt: string | undefined): Record<string, unknown> {
  if (interrupt !== undefined) return { [interrupt]: answer };
  if (pending.length === 1) return { [pending[0]!]: answer };
  if (pending.length > 1 && (!answer || typeof answer !== "object" || Array.isArray(answer) || !pending.some((id) => Object.hasOwn(answer, id))))
    usage(`This run has several interrupts (${pending.join(", ")}): answer them all with one object keyed by interrupt id`);
  return answer as Record<string, unknown>;
}
