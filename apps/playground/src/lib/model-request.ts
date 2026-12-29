import type { CheckpointData, ModelAttemptData, ThreadClient } from "@beavory/client";
import { readAll } from "./read-all";

type Execution = NonNullable<CheckpointData["execution"]>;
export interface ModelRequestView {
  instructions: { from: "agent" | "chat"; id: string; content: string }[];
  messages: CheckpointData["state"]["messages"];
  /** `plugin` is missing for the agent's own. */
  tools: { name: string; plugin?: string }[];
  options: Execution["modelOptions"] | null;
  output: Execution["output"];
  /** Plugins with a hook that may change the request before it is sent. What they change is not stored. */
  changedBy: string[];
}

/** The hooks that get a request and give back another. */
const CHANGING_HOOKS = ["context.prepare", "provider.request"];

/** What a model call was given, from the step stored just before it; `null` when that step is not there. */
export async function readModelRequest(thread: ThreadClient, call: Pick<ModelAttemptData, "contextRevision" | "streamId" | "turnId">, agentId: string): Promise<ModelRequestView | null> {
  // shortcut: reads the list of every step of the chat, until a step can be asked for by its revision
  const step = (await readAll(options => thread.listCheckpoints(options))).find(({ revision }) => revision === call.contextRevision + 1);
  if (!step) return null;
  const { state, execution } = await thread.getCheckpoint(step.id);
  if (execution?.phase !== "ModelPending" || execution.streamId !== call.streamId || execution.turnId !== call.turnId) return null;
  const { registryManifest: manifest, baseInstructions, modelOptions, output } = execution;
  const own = manifest.find(({ kind, id }) => kind === "agent" && id === agentId)?.pluginId;
  return {
    instructions: [
      ...baseInstructions.sections.map(({ id, content }) => ({ from: "agent" as const, id, content })),
      ...(state.instructions?.sections ?? []).map(({ id, content }) => ({ from: "chat" as const, id, content })),
    ],
    messages: state.messages,
    tools: manifest.filter(({ kind }) => kind === "tool").map(({ id, pluginId }) => pluginId === own ? { name: id } : { name: id, plugin: pluginId }),
    options: modelOptions ?? null,
    output,
    changedBy: [...new Set(manifest.filter(({ pluginId, id }) => CHANGING_HOOKS.some(event => id.startsWith(`${pluginId}:${event}:`))).map(({ pluginId }) => pluginId))],
  };
}
