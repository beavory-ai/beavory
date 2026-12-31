import { useCallback, useRef } from "react";
import type { AgentInfo, BeavoryClient } from "@beavory/client";
import { usePolled } from "@/hooks/use-polled";
import type { ChatStore } from "@/lib/chat-store";
import { readPlugins, type PluginView } from "@/lib/plugins";

export interface FoundPlugins { /** When the run they were read from started; `null` before the first run. */ at: string | null; plugins: readonly PluginView[] | null }

/** The plugins an agent had in its newest run: the server has no list of them. */
export function usePlugins(client: BeavoryClient, store: ChatStore, agent: AgentInfo): { value: FoundPlugins | null; problem: string } {
  // A run keeps its plugins, so its steps are read once.
  const last = useRef<{ runId: string; plugins: PluginView[] } | null>(null);
  return usePolled(useCallback(async (): Promise<FoundPlugins> => {
    if (agent.links.sessions === undefined) return { at: null, plugins: null };
    const [run] = (await client.getAgent(agent.id).listStreams({ limit: 1 })).items;
    if (!run) return { at: null, plugins: null };
    const plugins = last.current?.runId === run.id ? last.current.plugins : await store.read(agent, run.threadId, thread => readPlugins(thread, run, agent));
    last.current = plugins && { runId: run.id, plugins };
    return { at: run.startedAt, plugins };
  }, [client, store, agent]));
}
