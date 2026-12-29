import { runNew } from "./commands/new.js";
import { runGenerate } from "./commands/generate.js";
import { parseArgs } from "node:util";
import type { ScaffoldMetadata } from "./scaffolding/templates.js";
import { ProjectWizard } from "./scaffolding/project-wizard.js";
import type { ProjectOptions } from "./scaffolding/project-options.js";
import { CLI_ERROR_CODE, BeavoryCLIError } from "./errors.js";
import { spawnRunner } from "./commands/runner.js";
import { runDev } from "./playground/command.js";

const GRAPH_COMMAND = "graph";
const DEV_COMMAND = "dev";
const GRAPH_RUNNER = "graph-runner.js";

const help = `Usage:
  beavory new <name>
  beavory generate <agent|tool|controller|session|plugin|graph> <name>
  beavory g <agent|tool|controller|session|plugin|graph> <name>
  beavory dev [--url <server>] [--port <port>] [--host <address>]
  beavory graph list
  beavory graph run <graphId> (--input <json> | --input-file <path>)
  beavory graph resume <graphId> <runId> --answer <json> [--interrupt <id>]
  beavory graph recover <graphId> <runId>
  beavory graph runs <graphId> [--status <status>] [--limit <1-200>] [--cursor <cursor>]
  beavory graph draw <graphId> [-o <file>]

dev opens the playground: a web page to chat with the agents of your running
Beavory server and look inside each run. --url is that server, by default
http://127.0.0.1:4117. It does not start your project. A --host other than this
machine needs server.auth on the Beavory server.

graph runs the graphs registered in src/index.ts in-process: Agent nodes spend
real tokens. resume, recover and runs need a persistent graph store. A failed run
exits 1. recover continues a crashed run once its lease expires.
resume answers every pending interrupt: --answer goes to the only one (which
--interrupt may name); with several, pass one object keyed by interrupt id.

new asks about Controller, Session and storage before creating files.
Answer the prompts or pipe answers on stdin; cancel/EOF creates nothing.

Plugin options:
  --type basic|tool|hook|provider|storage|capability (default: basic)
  --event <event>  Required for hook, e.g. context.prepare or tool.before

Names use lowercase kebab-case. Generated files go into src/agents, src/tools,
src/controllers, src/sessions, src/plugins or src/graphs. Existing files are never overwritten.
  --help, -h      Show help
  --version, -v   Show version`;

export class BeavoryCLI {
  constructor(
    private readonly cwd: string,
    private readonly metadata: ScaffoldMetadata,
    private readonly version: string,
    private readonly print: (message: string) => void = console.log,
    private readonly chooseProject: (name: string) => Promise<ProjectOptions | null> = (name) => new ProjectWizard().run(name),
  ) { }

  /** Resolves to an exit code when the command sets one (graph commands). */
  async run(args: readonly string[]): Promise<number | void> {
    if (args.length === 0 || (args.length === 1 && ["--help", "-h"].includes(args[0]!))) {
      this.print(help);
      return;
    }
    if (args.length === 1 && ["--version", "-v"].includes(args[0]!)) {
      this.print(this.version);
      return;
    }
    // Graph options are parsed by the graph command itself, in the project process.
    if (args[0] === GRAPH_COMMAND) return spawnRunner(this.cwd, GRAPH_RUNNER, args.slice(1));
    if (args[0] === DEV_COMMAND) return runDev({ args: args.slice(1), print: this.print });
    const { positionals, values } = parseArgs({
      args: [...args], allowPositionals: true,
      options: { type: { type: "string" }, event: { type: "string" } },
    });
    const [command, ...rest] = positionals;
    if (command === "new") {
      if (rest.length !== 1 || Object.keys(values).length) throw new BeavoryCLIError(CLI_ERROR_CODE.INVALID_ARGUMENTS, "Usage: beavory new <name>");
      await runNew(rest[0], { cwd: this.cwd, metadata: this.metadata, print: this.print, chooseProject: this.chooseProject });
      return;
    }
    if (command !== "g" && command !== "generate") throw new BeavoryCLIError(CLI_ERROR_CODE.INVALID_ARGUMENTS, `Unknown command: ${command}. Run beavory --help.`);
    if (rest.length !== 2) throw new BeavoryCLIError(CLI_ERROR_CODE.INVALID_ARGUMENTS, "Usage: beavory generate <kind> <name>");
    const [kind, name] = rest;
    await runGenerate(kind!, name, values, { cwd: this.cwd, metadata: this.metadata, print: this.print });
  }
}
