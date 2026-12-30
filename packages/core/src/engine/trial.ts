import type { Agent } from "../agent.js";
import type { Controller } from "../controller.js";
import type { JsonObject } from "../helpers/json.js";
import type { MessageData } from "../messages/message.js";
import type { ModelAdapter, ModelChunk, ModelRef, ModelRequest, ModelSelection } from "../models/contract.js";
import { createMemoryBackend } from "../state/memory-backend.js";
import { StateQueries } from "../state/queries.js";
import type { Checkpoint, InterruptRecord, ListedStream, Page, PluginStateSnapshot, Scope, StreamsQuery } from "../state/schema.js";
import { guardStorage } from "../state/storage-errors.js";
import type { StorageBackend } from "../state/storage-ports.js";
import { STREAM_OUTCOME_STATUS, type StreamRecord, type StreamStatus, type ToolExecutionRecord } from "../trace/records.js";
import { completion, type Tool, type ToolCompletion, type ToolExecutionContext } from "../tools/tool.js";
import type { ExecutionRuntime } from "./runtime.js";
import { TRIAL } from "./trial-symbol.js";
import { streamOutcome } from "./outcome.js";
import type { StreamOutcome } from "../events/type.js";

/** Answers the tools and models of a call that must not act for real. */
export interface AgentTrial {
  /** What the tool would return, or a throw as its failure. `run` runs the tool for real and gives its checked completion. */
  tool(call: { tool: string; arguments: JsonObject; parent: string | null }, run: () => Promise<unknown>): Promise<unknown>;
  /** A model call of the agent's own loop; `run` calls the model. Auxiliary calls are not asked for. */
  model(request: ModelRequest, run: () => AsyncIterable<ModelChunk>): AsyncIterable<ModelChunk>;
}
/** A stored execution, as a trial repeats it. */
export interface TrialRun {
  agentId: string;
  status: StreamStatus;
  context: JsonObject | null;
  /** The conversation before the execution and its input. */
  input: MessageData[];
  tools: ToolExecutionRecord[];
  interrupts: InterruptRecord[];
  /** Of its Thread now; a tool that calls tools itself finds its stored calls there. */
  pluginStates: readonly PluginStateSnapshot[];
  stream: StreamRecord;
  /** What the call that ended it resolved with; null while it runs. */
  outcome: StreamOutcome | null;
}
/** What every Agent carries under TRIAL. */
export interface TrialAgent {
  /** The tools of the Agent and of its plugins. */
  tools(): readonly Tool[];
  /** What a selection, or none for the Agent's own, runs as; throws when nothing can run it. */
  model(selection?: ModelSelection): ModelRef;
  /** Null when no execution of that id is stored in the scope, undefined for an Agent without a Controller, which stores none. */
  readRun(streamId: string, scope?: Scope): Promise<TrialRun | null | undefined>;
  /** Whether it has a Controller; the two below need one. */
  storesRuns(): boolean;
  /** Its executions, newest `startedAt` first. */
  runs(query: Omit<StreamsQuery, "agentId">): Promise<Page<ListedStream>>;
  /** One execution without its messages; null when it is another Agent's or none in the scope. */
  run(streamId: string, scope?: Scope): Promise<StreamRecord | null>;
}

export function trialOf(signal: AbortSignal | undefined): AgentTrial | undefined {
  return (signal as { [TRIAL]?: AgentTrial } | undefined)?.[TRIAL];
}

/** The Controller's plugins over memory storage, so a trial leaves nothing in the developer's database. */
export function trialRuntime(controller: Controller): ExecutionRuntime {
  const backend = guardStorage(createMemoryBackend());
  return {
    id: controller.id, backend, queries: new StateQueries(backend), hooks: controller.hooks, sharedHooks: true, storesSteps: false,
    report: (error, context) => controller.report(error, context),
  };
}

/** The tool's completion as the trial answers it. A tool that asks the trial itself runs, with the trial on its context. */
export async function trialTool(
  trial: AgentTrial,
  tool: Tool,
  args: JsonObject,
  context: ToolExecutionContext,
  run: (context: ToolExecutionContext) => Promise<ToolCompletion>,
): Promise<ToolCompletion> {
  if (TRIAL in tool) return run({ ...context, [TRIAL]: trial } as ToolExecutionContext);
  let real: ToolCompletion | undefined;
  const value = await trial.tool({ tool: tool.name, arguments: args, parent: null }, async () => (real = await run(context)));
  return real !== undefined && value === real ? real : completion(await tool.checkResult(value));
}

/** The adapter with its calls handed to the trial. */
export function trialModel(trial: AgentTrial, adapter: ModelAdapter): ModelAdapter {
  return {
    ref: adapter.ref, validate: (request) => adapter.validate(request),
    stream: (request, context) => trial.model(request, () => adapter.stream(request, context)),
  };
}

export async function readTrialRun({ executions, threads, checkpoints }: StorageBackend, queries: StateQueries, streamId: string, scope?: Scope): Promise<TrialRun | null> {
  const stream = await executions.get("streams", streamId);
  const thread = stream && await queries.getThread(stream.threadId, { scope });
  if (!stream || !thread) return null;
  const head = (await checkpoints.get((await threads.get(thread.id))!.currentCheckpointId))!, { messages, pluginStates } = head.state;
  const first = messages.findIndex(({ id }) => stream.outputMessageIds.includes(id));
  const trigger = messages.findIndex(({ id }) => id === stream.triggerMessageId);
  const [tools, interrupts] = await Promise.all([executions.listRecords("tool_executions", thread.id), executions.listRecords("interrupts", thread.id)]);
  return {
    agentId: stream.agentId, status: stream.status, context: await contextOf(checkpoints, head, streamId, stream.startedAt),
    input: messages.slice(0, first < 0 ? trigger + 1 : first),
    tools: tools.filter((tool) => tool.streamId === streamId), interrupts: interrupts.filter((interrupt) => interrupt.streamId === streamId),
    pluginStates, stream,
    outcome: Object.values<string>(STREAM_OUTCOME_STATUS).includes(stream.status)
      ? streamOutcome({ stream, cp: head, records: new Map(tools.map((data) => [data.id, { kind: "tool_executions", id: data.id, threadId: thread.id, data }])) }, null) : null,
  };
}

/** The context is only in the checkpoints made while the execution ran. */
async function contextOf(checkpoints: StorageBackend["checkpoints"], { threadId, parentCheckpointId }: Checkpoint, streamId: string, startedAt: string): Promise<JsonObject | null> {
  // The Thread's last execution, usually the one asked for, ended right after its last own checkpoint.
  const last = parentCheckpointId === null ? null : (await checkpoints.get(parentCheckpointId))?.execution;
  if (last?.streamId === streamId) return last.context;
  // shortcut: reads the checkpoint list from the start of the Thread, give the stream record its context if long chats make this slow.
  for (let cursor: string | undefined; ;) {
    const page = await checkpoints.page(threadId, { cursor });
    for (const { id, createdAt } of page.items) {
      if (createdAt < startedAt) continue;
      const execution = (await checkpoints.get(id))?.execution;
      if (execution?.streamId === streamId) return execution.context;
    }
    if (!page.nextCursor) return null;
    cursor = page.nextCursor;
  }
}

/** What an Agent carries under TRIAL; `controller` is read when asked, since an Agent is bound after it is made. */
export function trialAgent(
  agent: Agent<any, any, any>,
  controller: () => Controller | undefined,
  chooseModel: (selection: ModelSelection) => { ref: ModelRef },
): TrialAgent {
  return {
    model: (selection) => chooseModel(selection ?? agent.getModel()).ref,
    tools: () => {
      const bound = controller();
      if (!bound) return agent.listTools();
      bound.requireReady();
      const lease = bound.hooks.capture();
      const tools = lease.list("tool");
      void lease.release();
      return tools;
    },
    readRun: async (streamId, scope) => {
      const bound = controller();
      bound?.requireReady();
      return bound ? readTrialRun(bound.backend, bound.queries, streamId, scope) : undefined;
    },
    storesRuns: () => controller() !== undefined,
    runs: (query) => controller()!.listStreams(query),
    run: async (streamId, scope) => {
      const { backend, queries } = controller()!, stream = await backend.executions.get("streams", streamId);
      return stream?.agentId === agent.id && await queries.getThread(stream.threadId, { scope }) ? stream : null;
    },
  };
}
