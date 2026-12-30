import { BeavoryError, canonicalJson, fail, STREAM_STATUS, type Agent, type JsonObject, type JsonValue, type Scope } from "@beavory/core";
import { EVAL_ERROR_CODE, evalError, INVALID_CONFIGURATION } from "./errors.js";
import { messageValue, TRIAL, trialAgent, type StoredRun } from "./run-case.js";
import type { CreateEvalCase } from "./store.js";
import type { SavedApproval, SavedToolResult } from "./types.js";

/** Core's code for a run that is not there. */
export const STREAM_NOT_FOUND = "StreamNotFound";
const ENDED: readonly string[] = [STREAM_STATUS.COMPLETED, STREAM_STATUS.STOPPED, STREAM_STATUS.FAILED, STREAM_STATUS.CANCELLED];

/** What a tool that calls tools itself (Code Mode) gives under TRIAL. */
export interface TrialTool {
  /** The tools it can call. */
  paths: readonly string[];
  /** What the calls of one of its executions gave, where they were stored. */
  storedCalls(pluginStates: StoredRun["pluginStates"], toolExecutionId: string): readonly { tool: string; arguments: JsonObject; output?: JsonValue; error?: string }[];
}
export const trialToolOf = (agent: Agent<any, any, any>, name: string): TrialTool | undefined =>
  (trialAgent(agent).tools().find((tool) => tool.name === name) as { [TRIAL]?: TrialTool } | undefined)?.[TRIAL];

/** The content of a case that repeats a stored run. */
export async function contentOfRun(agent: Agent<any, any, any>, streamId: string, scope: Scope | undefined): Promise<Omit<CreateEvalCase, "id" | "datasetId">> {
  const run = await trialAgent(agent).readRun(streamId, scope);
  if (run === undefined) fail(INVALID_CONFIGURATION, `Agent ${agent.id} stores no runs: it has no Controller`);
  if (run === null) throw new BeavoryError(STREAM_NOT_FOUND, "Stream not found: " + streamId);
  if (run.agentId !== agent.id) fail(INVALID_CONFIGURATION, `Stream ${streamId} is a run of agent ${run.agentId}, not of the dataset's agent ${agent.id}`);
  if (!ENDED.includes(run.status)) evalError(EVAL_ERROR_CODE.CONFLICT, `Stream ${streamId} is ${run.status}; only a run that ended can become a case`, { status: run.status });

  const toolResults = run.tools.flatMap(({ id, toolName: tool, arguments: args, status, output, result, error }): SavedToolResult[] => {
    const inner = trialToolOf(agent, tool);
    // A script runs again and asks for its calls; its old result would hide them.
    if (inner) return inner.storedCalls(run.pluginStates, id).map((call) => call as SavedToolResult);
    if (status === "failed") return [{ tool, arguments: args, error: error!.message }];
    if (status !== "succeeded") return [];
    const [first] = result?.content ?? [], value = output ?? messageValue(result);
    // Content other than data and text, such as an image, cannot be saved; the case asks for it.
    return value === null && first?.type !== "data" ? [] : [{ tool, arguments: args, output: value }];
  });

  const approvals: SavedApproval[] = [];
  for (const { definitionId: interruption, payload, actionRef, status, response } of run.interrupts) {
    if (status !== "resolved") continue;
    const tool = run.tools.find(({ id }) => id === actionRef?.toolExecutionId), asked = payload as { tool?: string; input?: JsonObject; invalidResponse?: string } | null;
    const inner = tool && interruption === tool.toolName && trialToolOf(agent, tool.toolName) && asked?.tool !== undefined;
    const approval = !tool ? { interruption, payload, value: response }
      : { interruption, tool: inner ? asked!.tool! : tool.toolName, arguments: inner ? asked!.input! : tool.arguments, value: response };
    const last = approvals.at(-1);
    // Asked again because the answer before did not fit.
    if (inner && asked!.invalidResponse !== undefined && last && canonicalJson([last.tool, last.arguments]) === canonicalJson([approval.tool, approval.arguments])) approvals.pop();
    approvals.push(approval);
  }
  return { input: run.input, context: run.context, toolResults, approvals };
}
