import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import type * as GraphPackage from "@beavory/graph";
import type { Graph, GraphAnswer, GraphEvent, GraphRun, GraphRunStatus, GraphStore } from "@beavory/graph";
import type { Beavory } from "@beavory/server";
import { CLI_ERROR_CODE, BeavoryCLIError } from "../errors.js";

/** The project's `@beavory/graph`, loaded only to recognize its MemoryGraphStore. */
export type GraphModule = Pick<typeof GraphPackage, "MemoryGraphStore">;
/** A registered graph, whose state and interruptions the CLI does not know. */
type AnyGraph = Graph<any, any, any, any, any>;
export interface GraphIO {
  print(line: string): void;
  readFile(path: string): Promise<string>;
  writeFile(path: string, text: string): Promise<void>;
  signal?: AbortSignal;
}

const SUBCOMMAND = { LIST: "list", RUN: "run", RESUME: "resume", RECOVER: "recover", RUNS: "runs", DRAW: "draw" } as const;
type Subcommand = (typeof SUBCOMMAND)[keyof typeof SUBCOMMAND];
export const USAGE = {
  [SUBCOMMAND.LIST]: "Usage: beavory graph list",
  [SUBCOMMAND.RUN]: "Usage: beavory graph run <graphId> (--input <json> | --input-file <path>)",
  [SUBCOMMAND.RESUME]: "Usage: beavory graph resume <graphId> <runId> --answer <json> [--interrupt <id>]",
  [SUBCOMMAND.RECOVER]: "Usage: beavory graph recover <graphId> <runId>",
  [SUBCOMMAND.RUNS]: "Usage: beavory graph runs <graphId> [--status <status>] [--limit <1-200>] [--cursor <cursor>]",
  [SUBCOMMAND.DRAW]: "Usage: beavory graph draw <graphId> [-o <file>]",
} as const;
/** The `--status` values; `graph-command.types.test.ts` checks it names every run status. */
export const RUN_STATUSES = ["running", "suspended", "completed", "stopped", "failed", "cancelled"] as const satisfies readonly GraphRunStatus[];
const LIMIT_PATTERN = /^[1-9]\d*$/;
const RUN_NOT_FOUND = "GraphRunNotFound";
const OUTCOME_STATUS_COMPLETED = "completed";
const MEMORY_STORE_HINT = "This graph uses MemoryGraphStore, so its runs end with the process. Register a persistent GraphStore to resume, recover or list runs from the CLI.";
export const FAILED_EXIT_CODE = 1;
const OPTIONS: Record<Subcommand, ParseArgsOptionsConfig> = {
  [SUBCOMMAND.LIST]: {},
  [SUBCOMMAND.RUN]: { input: { type: "string" }, "input-file": { type: "string" } },
  [SUBCOMMAND.RESUME]: { answer: { type: "string" }, interrupt: { type: "string" } },
  [SUBCOMMAND.RECOVER]: {},
  [SUBCOMMAND.RUNS]: { status: { type: "string" }, limit: { type: "string" }, cursor: { type: "string" } },
  [SUBCOMMAND.DRAW]: { output: { type: "string", short: "o" } },
};
const POSITIONALS: Record<Subcommand, number> = {
  [SUBCOMMAND.LIST]: 0, [SUBCOMMAND.RUN]: 1, [SUBCOMMAND.RESUME]: 2, [SUBCOMMAND.RECOVER]: 2, [SUBCOMMAND.RUNS]: 1, [SUBCOMMAND.DRAW]: 1,
};

const usage = (message: string): never => { throw new BeavoryCLIError(CLI_ERROR_CODE.INVALID_ARGUMENTS, message); };
function json(text: string, option: string): unknown {
  try { return JSON.parse(text); }
  catch { return usage(`${option} must be JSON`); }
}
export interface ParsedGraphCommand {
  subcommand: Subcommand;
  positionals: string[];
  values: Record<string, string | undefined>;
}

/** Checks a `beavory graph` command line without a project, so usage errors never load or connect anything. */
export function parseGraphCommand(args: readonly string[]): ParsedGraphCommand {
  const [name, ...rest] = args;
  if (!name || !Object.hasOwn(USAGE, name))
    return usage(`${name ? `Unknown graph command: ${name}\n` : ""}${Object.values(USAGE).join("\n")}`);
  const subcommand = name as Subcommand;
  let parsed;
  try { parsed = parseArgs({ args: rest, allowPositionals: true, strict: true, options: OPTIONS[subcommand] }); }
  catch (error) { return usage(`${(error as Error).message}\n${USAGE[subcommand]}`); }
  if (parsed.positionals.length !== POSITIONALS[subcommand]) usage(USAGE[subcommand]);
  const values = parsed.values as Record<string, string | undefined>;
  if (subcommand === SUBCOMMAND.RUN && (values.input === undefined) === (values["input-file"] === undefined)) usage("Pass exactly one of --input or --input-file");
  if (values.input !== undefined) json(values.input, "--input");
  if (subcommand === SUBCOMMAND.RESUME && values.answer === undefined) usage(USAGE[SUBCOMMAND.RESUME]);
  if (values.answer !== undefined) json(values.answer, "--answer");
  if (values.status !== undefined && !(RUN_STATUSES as readonly string[]).includes(values.status)) usage(`--status must be one of ${RUN_STATUSES.join(", ")}`);
  // An empty --cursor would silently mean the first page, so it is refused like a bad --limit.
  if ((values.limit !== undefined && !LIMIT_PATTERN.test(values.limit)) || values.cursor === "") usage(USAGE[SUBCOMMAND.RUNS]);
  return { subcommand, positionals: parsed.positionals, values };
}

/** Runs one `beavory graph` command; resolves to the process exit code. Usage and domain errors are thrown. */
export async function graphCommand(beavory: Beavory, loadGraphModule: () => Promise<GraphModule>, args: readonly string[], io: GraphIO): Promise<number> {
  const { subcommand, positionals: [graphId, runId], values } = parseGraphCommand(args);
  // A stop that arrived while the project loaded means the command never starts.
  io.signal?.throwIfAborted();
  const registration = (id: string) => {
    const { graph, store } = beavory.getGraph(id);
    return { graph: graph as unknown as AnyGraph, store: store as unknown as GraphStore };
  };
  const notFound = async (store: GraphStore, error: unknown): Promise<never> => {
    const { MemoryGraphStore } = await loadGraphModule();
    // Checked by code: a globally installed CLI has its own @beavory/core, so the project's errors are not its BeavoryError.
    if ((error as { code?: unknown } | null)?.code === RUN_NOT_FOUND && store instanceof MemoryGraphStore)
      throw new BeavoryCLIError(RUN_NOT_FOUND, `${(error as Error).message}. ${MEMORY_STORE_HINT}`, { cause: error });
    throw error;
  };
  const follow = async (events: AsyncIterable<GraphEvent<AnyGraph>>): Promise<number> => {
    let runId = "";
    for await (const event of events) {
      if (event.type === "graph.started") { runId = event.runId; io.print(`run ${runId}`); }
      else if (event.type === "step.start") io.print(`step ${event.step}: ${event.nodes.join(", ")}`);
      else if (event.type === "node.progress") io.print(`  ${event.node} progress ${JSON.stringify(event.progress)}`);
      else if (event.type === "node.end") io.print(`  ${event.node} done`);
      else if (event.type === "graph.suspended") {
        io.print(`suspended ${runId}`);
        for (const interrupt of event.outcome.interrupts) io.print(`  ${interrupt.id}  ${JSON.stringify(interrupt.payload)}`);
        io.print(`Resume with: beavory graph resume ${graphId} ${runId} --answer '<json>'`);
      } else if (event.type === "graph.end") {
        const { status, reason, state, error } = event.outcome;
        if (status === OUTCOME_STATUS_COMPLETED) { io.print(status); io.print(JSON.stringify(state, null, 2)); continue; }
        // Failed with its error; stopped or cancelled with its reason.
        io.print(error ? `${status}: ${error.code}: ${error.message}` : `${status}: ${reason}`);
        return FAILED_EXIT_CODE;
      }
    }
    return 0;
  };

  if (subcommand === SUBCOMMAND.LIST) {
    const graphs = beavory.listGraphs();
    if (!graphs.length) io.print("No graphs registered.");
    for (const { graph } of graphs) io.print(`${graph.id}  ${graph.describe().nodes.join(", ")}`);
    return 0;
  }
  if (subcommand === SUBCOMMAND.DRAW) {
    const { mermaid } = beavory.getGraph(graphId!).graph.describe();
    if (values.output === undefined) io.print(mermaid);
    else { await io.writeFile(values.output, mermaid); io.print("Wrote " + values.output); }
    return 0;
  }
  if (subcommand === SUBCOMMAND.RUN) {
    const input = values.input !== undefined ? json(values.input, "--input") : json(await io.readFile(values["input-file"]!), "--input-file");
    const { graph, store } = registration(graphId!);
    // The graph parses the input; the CLI only knows it is JSON.
    return follow(graph.stream(input as never, { store, signal: io.signal }));
  }
  if (subcommand === SUBCOMMAND.RESUME) {
    const { graph, store } = registration(graphId!);
    try {
      const run = await store.get(graph.id, runId!);
      // A missing run is reported by the graph itself, so the error code and message stay the graph's.
      const keyed = run ? resolveAnswers(run.interrupts.map(({ id }) => id), json(values.answer!, "--answer"), values.interrupt) : {};
      const answers = Object.entries(keyed).map(([id, value]) => ({ interrupt: { id }, value: value as GraphAnswer["value"] }));
      return await follow(graph.stream({ resume: { runId: runId!, answers } }, { store, signal: io.signal }));
    } catch (error) { return notFound(store, error); }
  }
  if (subcommand === SUBCOMMAND.RECOVER) {
    const { graph, store } = registration(graphId!);
    // The graph checks the run's status and lease, so its errors stay the graph's.
    try { return await follow(graph.stream({ recover: { runId: runId! } }, { store, signal: io.signal })); }
    catch (error) { return notFound(store, error); }
  }
  const { graph, store } = registration(graphId!);
  const page = await store.list({
    graphId: graph.id,
    ...(values.status ? { status: values.status as GraphRun["status"] } : {}),
    ...(values.limit !== undefined ? { limit: Number(values.limit) } : {}),
    ...(values.cursor !== undefined ? { cursor: values.cursor } : {}),
  });
  if (!page.items.length) {
    const { MemoryGraphStore } = await loadGraphModule();
    io.print(store instanceof MemoryGraphStore && values.status === undefined ? MEMORY_STORE_HINT : "No runs.");
  }
  for (const run of page.items) io.print(`${run.runId}  ${run.status}  ${run.createdAt}`);
  if (page.nextCursor) io.print(`Next cursor: ${page.nextCursor}`);
  return 0;
}

/**
 * One answer goes to the only pending interrupt, which `--interrupt` may name. A resume answers every pending
 * interrupt, so several take one keyed object and `--interrupt` is refused rather than leaving the others unanswered.
 */
function resolveAnswers(pending: readonly string[], answer: unknown, interrupt: string | undefined): Record<string, unknown> {
  if (interrupt !== undefined) {
    if (pending.length > 1)
      usage(`This run has several interrupts (${pending.join(", ")}) and a resume answers them all: drop --interrupt and pass one --answer object keyed by interrupt id`);
    // A run that is not suspended has none pending; the graph reports its status.
    if (pending.length && !pending.includes(interrupt)) usage(`No pending interrupt ${interrupt}; the run waits on ${pending.join(", ")}`);
    return { [interrupt]: answer };
  }
  // An object whose keys are exactly the pending ids is already keyed, also for a single interrupt.
  if (isKeyed(pending, answer)) return answer as Record<string, unknown>;
  if (pending.length === 1) return { [pending[0]!]: answer };
  if (pending.length > 1 && (!answer || typeof answer !== "object" || Array.isArray(answer) || !pending.some((id) => Object.hasOwn(answer, id))))
    usage(`This run has several interrupts (${pending.join(", ")}): answer them all with one object keyed by interrupt id`);
  // A run with none pending is refused by the graph before it reads the answers.
  return pending.length ? answer as Record<string, unknown> : {};
}

function isKeyed(pending: readonly string[], answer: unknown): boolean {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return false;
  const keys = Object.keys(answer);
  return keys.length === pending.length && keys.every((key) => pending.includes(key));
}
