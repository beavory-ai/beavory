import type { AgentInfo, CheckpointData, ListedStreamData, ThreadClient } from "@beavory/client";
import { readAll } from "./read-all";

type Registration = NonNullable<CheckpointData["execution"]>["registryManifest"][number];
export interface PluginView {
  id: string;
  version: number;
  tools: string[];
  /** `acts`: it can change or stop the run; the others only watch. */
  hooks: { event: string; acts: boolean }[];
  /** What it can ask a person. */
  asks: string[];
  others: { kind: string; id: string }[];
}

/** The server's own, on every agent. */
const SERVER_PLUGIN = "beavory.server.observer";
const HOOK = "handler";
const MAX_CHECKPOINTS_READ = 5;

/** The plugins of an agent, from what one of its runs registered. The agent's own tools are not a plugin's. */
export function pluginsOf(manifest: readonly Registration[], agentId: string): PluginView[] {
  const own = manifest.find(({ kind, id }) => kind === "agent" && id === agentId)?.pluginId, plugins = new Map<string, PluginView>();
  for (const { pluginId, pluginVersion = 1, kind, id, requiredForContinuation } of manifest) {
    if (pluginId === own || pluginId === SERVER_PLUGIN) continue;
    const plugin = plugins.get(pluginId) ?? { id: pluginId, version: pluginVersion, tools: [], hooks: [], asks: [], others: [] };
    plugins.set(pluginId, plugin);
    if (kind === "tool") plugin.tools.push(id);
    else if (kind === "interruption") plugin.asks.push(id);
    else if (kind === HOOK) {
      // `<plugin>:<event>:<number>`
      const event = id.slice(pluginId.length + 1, id.lastIndexOf(":")), known = plugin.hooks.find(hook => hook.event === event);
      if (known) known.acts ||= requiredForContinuation; else plugin.hooks.push({ event, acts: requiredForContinuation });
    } else plugin.others.push({ kind, id: id.startsWith(pluginId + ":") ? id.slice(pluginId.length + 1) : id });
  }
  return [...plugins.values()];
}

/** `null` when the run left no step to read it from. */
export async function readPlugins(thread: ThreadClient, run: Pick<ListedStreamData, "id">, agent: Pick<AgentInfo, "id">): Promise<PluginView[] | null> {
  // The end of a run keeps no registrations, so it is read from a step before.
  const steps = (await readAll(options => thread.listCheckpoints(options))).filter(({ cause }) => cause !== "Terminal" && cause !== "ThreadCreated");
  for (const { id } of steps.reverse().slice(0, MAX_CHECKPOINTS_READ)) {
    const { execution } = await thread.getCheckpoint(id);
    if (execution?.streamId === run.id) return pluginsOf(execution.registryManifest, agent.id);
  }
  return null;
}
