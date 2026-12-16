import { session as sessionHooks, tool as toolHooks, type Plugin, type PluginContext } from "@tessar/core";
import { Tool } from "@tessar/core/tool";
import { APPLY_PATCH, createApplyPatch, type ApplyPatchOptions } from "./apply-patch.js";
import { BackgroundCommands, createStopCommand, STOP_COMMAND, type BackgroundOptions } from "./background.js";
import { EDIT_FILE, createEditFile, type EditFileOptions } from "./edit-file.js";
import { EXEC_COMMAND, createExecCommand, type ExecCommandOptions } from "./exec-command.js";
import { invalidConfiguration } from "./errors.js";
import { READ_FILE, createReadFile } from "./read-file.js";
import { resolveWorkspaceRoot } from "./workspace.js";

const TOOL_NAMES = new Set<string>([APPLY_PATCH, EDIT_FILE, READ_FILE, EXEC_COMMAND, STOP_COMMAND]);
type ToolOptions<Options extends object = object> = false | (Options & { name?: string });
/** Reject paths that resolve outside root, including through links. Off by default. */
type Confinable = { confine?: boolean };

export interface WorkspaceOptions {
  tools?: {
    [APPLY_PATCH]?: ToolOptions<Confinable & { reconcile?: ApplyPatchOptions["reconcilePatch"] }>;
    [EDIT_FILE]?: ToolOptions<Confinable & { reconcile?: EditFileOptions["reconcileEdit"] }>;
    [READ_FILE]?: ToolOptions<Confinable>;
    /** Disabled unless set: commands run with the host's operating-system permissions. */
    [EXEC_COMMAND]?: true | ToolOptions<Omit<ExecCommandOptions, "root"> & BackgroundOptions>;
    /** Registered with exec_command; only renaming applies. */
    [STOP_COMMAND]?: { name?: string };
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

const confined = (options: unknown) => (options as Confinable | undefined)?.confine === true;

function execOptions<Options extends object>(options: true | ToolOptions<Options> | undefined): ToolOptions<Options> {
  if (options === undefined) return false;
  return options === true ? {} as Options : options;
}

export class WorkspacePlugin implements Plugin {
  readonly id = "workspace";
  readonly configurationId: string;
  readonly #tools: readonly Tool[];
  readonly #background?: { commands: BackgroundCommands; exec: string; stop: string };

  constructor(root: string, { tools }: WorkspaceOptions = {}) {
    const workspaceRoot = resolveWorkspaceRoot(root);
    if (tools !== undefined) {
      if (tools === null || typeof tools !== "object" || Array.isArray(tools))
        invalidConfiguration("Workspace tools must be configured with an object");
      for (const name of Object.keys(tools))
        if (!TOOL_NAMES.has(name))
          invalidConfiguration(`Unknown workspace tool: ${name}`);
    }
    const exec = execOptions(tools?.[EXEC_COMMAND]);
    // An unsandboxed shell reaches any file the host user can, so confining a file tool beside one would mislead.
    if ([tools?.[READ_FILE], tools?.[EDIT_FILE], tools?.[APPLY_PATCH]].some(confined) && exec !== false && !exec.sandbox)
      invalidConfiguration("A confined file tool needs exec_command to run in its sandbox: set tools.exec_command.sandbox");
    const patch = configureTool(tools?.[APPLY_PATCH], (options) =>
      createApplyPatch({ root: workspaceRoot, confine: options?.confine, reconcilePatch: options?.reconcile }));
    const edit = configureTool(tools?.[EDIT_FILE], (options) =>
      createEditFile({ root: workspaceRoot, confine: options?.confine, reconcileEdit: options?.reconcile }));
    const writers = [patch, edit].filter((tool) => tool !== undefined);
    const confinedWriters = [
      ...(patch && confined(tools?.[APPLY_PATCH]) ? [patch.name] : []),
      ...(edit && confined(tools?.[EDIT_FILE]) ? [edit.name] : []),
    ].toSorted();
    const commands = exec === false ? undefined : new BackgroundCommands(exec);
    const execTool = configureTool(exec, (options) => createExecCommand({ ...options, root: workspaceRoot }, commands));
    const stopTool = commands && configureTool(tools?.[STOP_COMMAND] ?? {}, () => createStopCommand(commands));
    if (commands && execTool && stopTool) this.#background = { commands, exec: execTool.name, stop: stopTool.name };
    this.#tools = [
      ...writers,
      configureTool(tools?.[READ_FILE], (options) => createReadFile({ root: workspaceRoot, confine: options?.confine })),
      execTool,
      stopTool,
    ].filter((tool) => tool !== undefined);
    // Preserve the configuration identity stored by existing write-tool checkpoints.
    this.configurationId = JSON.stringify({
      root: workspaceRoot,
      tools: writers.map(({ name }) => name).toSorted(),
      // A write interrupted under one boundary must not resume under another.
      ...(confinedWriters.length && { confined: confinedWriters }),
    });
  }

  setup(tessar: PluginContext): void {
    for (const tool of this.#tools) tessar.tools.register(tool);
    const background = this.#background;
    if (!background) return;
    tessar.hook(toolHooks.before, ({ payload }, { session }) => {
      const { tool, arguments: input } = payload;
      if ((tool.name === background.exec && input.background === true) || tool.name === background.stop)
        background.commands.claim(payload.toolExecutionId, session);
    });
    tessar.hook(sessionHooks.closed, (_event, { session }) => background.commands.close(session.id));
    tessar.defer(() => background.commands.dispose());
  }
}
