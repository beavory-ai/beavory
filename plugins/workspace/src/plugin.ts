import { session as sessionHooks, stream as streamHooks, tool as toolHooks, type Plugin, type PluginContext, type Scope } from "@beavory/core";
import { Tool } from "@beavory/core/tool";
import type { Sandbox } from "@beavory/sandbox";
import { APPLY_PATCH, createApplyPatch, type ApplyPatchOptions } from "./apply-patch.js";
import { BackgroundCommands, COMMAND_OUTPUT, createCommandOutput, createStopCommand, STOP_COMMAND, type BackgroundOptions } from "./background.js";
import { EDIT_FILE, createEditFile, type EditFileOptions } from "./edit-file.js";
import { EXEC_COMMAND, createExecCommand, type ExecCommandOptions } from "./exec-command.js";
import { invalidConfiguration } from "./errors.js";
import { READ_FILE, createReadFile } from "./read-file.js";
import { ScopedSandboxes, type SandboxForScope } from "./scoped-sandboxes.js";
import { fileRootPath, validateSandbox } from "./workspace.js";

const TOOL_NAMES = new Set<string>([APPLY_PATCH, EDIT_FILE, READ_FILE, EXEC_COMMAND, STOP_COMMAND, COMMAND_OUTPUT]);
// Under their default names: a renamed tool runs, but typed Agents list it under its default name.
declare module "@beavory/core" {
  interface ToolMap {
    [APPLY_PATCH]: ReturnType<typeof createApplyPatch>;
    [EDIT_FILE]: ReturnType<typeof createEditFile>;
    [READ_FILE]: ReturnType<typeof createReadFile>;
    [EXEC_COMMAND]: ReturnType<typeof createExecCommand>;
    [STOP_COMMAND]: ReturnType<typeof createStopCommand>;
    [COMMAND_OUTPUT]: ReturnType<typeof createCommandOutput>;
  }
}
type ToolOptions<Options extends object = object> = false | (Options & { name?: string });
/** Reject paths that resolve outside root, including through links. On by default with a sandbox, off without one. */
type Confinable = { confine?: boolean };

/** Set exactly one of root and sandbox. */
export interface WorkspaceOptions {
  /** Run every tool on the host with the application's operating-system permissions. */
  root?: string;
  /** Run commands in this sandbox; file tools work on its files, on the host for a local one, and are confined to its root by default. A function gives each scope, such as a user, a sandbox of its own; the plugin closes those. */
  sandbox?: Sandbox | SandboxForScope;
  tools?: {
    [APPLY_PATCH]?: ToolOptions<Confinable & { reconcile?: ApplyPatchOptions["reconcilePatch"] }>;
    [EDIT_FILE]?: ToolOptions<Confinable & { reconcile?: EditFileOptions["reconcileEdit"] }>;
    [READ_FILE]?: ToolOptions<Confinable>;
    /** Enabled by default; without a sandbox, commands run with the host's operating-system permissions. */
    [EXEC_COMMAND]?: true | ToolOptions<Omit<ExecCommandOptions, "root" | "sandbox"> & BackgroundOptions>;
    /** Registered with exec_command; only renaming applies. */
    [STOP_COMMAND]?: { name?: string };
    /** Registered with exec_command; only renaming applies. */
    [COMMAND_OUTPUT]?: { name?: string };
  };
}

function configureTool<Options extends { name?: string }>(
  options: false | Options | undefined,
  create: (options?: Options) => Tool,
): Tool | undefined {
  if (options === false) return;
  if (options !== undefined && (options === null || typeof options !== "object" || Array.isArray(options)))
    invalidConfiguration("Workspace tool options must be an object or false");
  const tool = create(options);
  const name = options?.name ?? tool.name;
  return name === tool.name ? tool : new Tool({ ...tool, name });
}

function execOptions<Options extends object>(options: true | ToolOptions<Options> | undefined): ToolOptions<Options> {
  if (options === undefined || options === true) return {} as Options;
  if (options !== false && (options === null || typeof options !== "object" || Array.isArray(options)))
    invalidConfiguration("tools.exec_command must be true, false or an options object");
  return options;
}

export class WorkspacePlugin implements Plugin {
  readonly id = "workspace";
  readonly configurationId: string;
  readonly #tools: readonly Tool[];
  readonly #background?: { commands: BackgroundCommands; exec: string; stop: string; output: string };
  readonly #sandbox?: Sandbox;
  readonly #scoped?: ScopedSandboxes;

  constructor(options: WorkspaceOptions) {
    if (options === null || typeof options !== "object")
      invalidConfiguration("WorkspacePlugin takes an options object with root or sandbox");
    const { root, tools } = options;
    const scoped = typeof options.sandbox === "function" ? new ScopedSandboxes(options.sandbox) : undefined;
    const sandbox = typeof options.sandbox === "function" ? undefined : options.sandbox;
    if ((root === undefined) === (options.sandbox === undefined))
      invalidConfiguration("WorkspacePlugin needs exactly one of root or sandbox");
    if (sandbox !== undefined) validateSandbox(sandbox);
    this.#sandbox = sandbox;
    this.#scoped = scoped;
    const workspaceRoot = scoped ? undefined : fileRootPath(sandbox, root);
    const location = sandbox || scoped ? { sandbox } : { root: workspaceRoot };
    const confined = (tool: unknown) => (tool as Confinable | undefined)?.confine ?? options.sandbox !== undefined;
    if (tools !== undefined) {
      if (tools === null || typeof tools !== "object" || Array.isArray(tools))
        invalidConfiguration("Workspace tools must be configured with an object");
      for (const name of Object.keys(tools))
        if (!TOOL_NAMES.has(name))
          invalidConfiguration(`Unknown workspace tool: ${name}`);
    }
    const exec = execOptions(tools?.[EXEC_COMMAND]);
    if (exec !== null && typeof exec === "object" && "sandbox" in exec)
      invalidConfiguration("tools.exec_command.sandbox was removed: pass a sandbox, such as a LocalSandbox, to WorkspacePlugin");
    // An unsandboxed shell reaches any file the host user can, so confining a file tool beside one would mislead.
    if (!options.sandbox && exec !== false && [tools?.[READ_FILE], tools?.[EDIT_FILE], tools?.[APPLY_PATCH]].some(confined))
      invalidConfiguration("A confined file tool beside exec_command needs a sandbox, or commands reach files outside root: pass sandbox or disable tools.exec_command");
    // Recovery asks before the Session is known, so there is no telling whose files to look at.
    if (scoped && [tools?.[EDIT_FILE], tools?.[APPLY_PATCH]].some((tool) => tool && tool.reconcile !== undefined))
      invalidConfiguration("reconcile needs one sandbox for all: it cannot know whose sandbox an interrupted write was in");
    const patch = configureTool(tools?.[APPLY_PATCH], (options) =>
      createApplyPatch({ ...location, confine: options?.confine, reconcilePatch: options?.reconcile }, scoped));
    const edit = configureTool(tools?.[EDIT_FILE], (options) =>
      createEditFile({ ...location, confine: options?.confine, reconcileEdit: options?.reconcile }, scoped));
    const writers = [patch, edit].filter((tool) => tool !== undefined);
    const confinedWriters = [
      ...(patch && confined(tools?.[APPLY_PATCH]) ? [patch.name] : []),
      ...(edit && confined(tools?.[EDIT_FILE]) ? [edit.name] : []),
    ].toSorted();
    const commands = exec === false ? undefined : new BackgroundCommands(exec, tools?.[COMMAND_OUTPUT]?.name);
    const execTool = configureTool(exec, (options) => createExecCommand({ ...options, ...location }, commands, scoped));
    const stopTool = commands && configureTool(tools?.[STOP_COMMAND] ?? {}, () => createStopCommand(commands));
    const outputTool = commands && configureTool(tools?.[COMMAND_OUTPUT] ?? {}, () => createCommandOutput(commands));
    if (commands && execTool && stopTool && outputTool)
      this.#background = { commands, exec: execTool.name, stop: stopTool.name, output: outputTool.name };
    this.#tools = [
      ...writers,
      configureTool(tools?.[READ_FILE], (options) => createReadFile({ ...location, confine: options?.confine }, scoped)),
      execTool,
      stopTool,
      outputTool,
    ].filter((tool) => tool !== undefined);
    // Preserve the configuration identity stored by existing write-tool checkpoints.
    this.configurationId = JSON.stringify({
      root: workspaceRoot,
      tools: writers.map(({ name }) => name).toSorted(),
      // A write interrupted under one boundary must not resume under another.
      ...(confinedWriters.length && { confined: confinedWriters }),
      ...(scoped && { sandbox: { per: "scope" } }),
      ...(sandbox && { sandbox: { isolation: sandbox.isolation, root: sandbox.root, ...(sandbox.location === "remote" && { location: sandbox.location }) } }),
    });
  }

  /** Starts the one sandbox, so an unavailable one fails Controller initialization; the developer closes it. Those per scope start with their first call. */
  async setup(beavory: PluginContext): Promise<void> {
    await this.#sandbox?.start();
    for (const tool of this.#tools) beavory.tools.register(tool);
    const background = this.#background, scoped = this.#scoped;
    if (scoped) {
      const names = new Set(this.#tools.map(({ name }) => name));
      beavory.hook(toolHooks.start, ({ payload, scope, sessionId, streamId }) => {
        if (names.has(payload.toolName)) scoped.claim(payload.toolExecutionId, sessionId ?? streamId!, (scope ?? {}) as Scope);
      });
      // An execution without a Session holds its sandbox only while it runs.
      for (const ended of [streamHooks.end, streamHooks.suspended] as const)
        beavory.hook(ended, ({ sessionId, streamId }) => sessionId === undefined ? scoped.release(streamId!) : undefined);
    }
    if (background || scoped) {
      beavory.hook(sessionHooks.closed, async (_event, { session }) => {
        try { await background?.commands.close(session.id); } finally { await scoped?.release(session.id); }
      });
      beavory.defer(async () => {
        try { await background?.commands.dispose(); } finally { await scoped?.dispose(); }
      });
    }
    if (!background) return;
    beavory.hook(toolHooks.before, ({ payload }, { session }) => {
      const { tool, arguments: input } = payload;
      if ((tool.name === background.exec && input.background === true) || tool.name === background.stop
        || tool.name === background.output)
        background.commands.claim(payload.toolExecutionId, session);
    });
  }
}
