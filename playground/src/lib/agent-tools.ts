import type { AgentInfo, BeavoryClient, PluginInfo, ToolInfo } from "@beavory/client";

/** A tool of an agent; `plugin` names the plugin that adds it. */
export interface AgentTool extends ToolInfo { plugin?: string }

/** None for an agent without a Controller, which cannot have any. */
export const pluginsOf = async (client: BeavoryClient, agent: AgentInfo): Promise<readonly PluginInfo[]> =>
  agent.links.sessions === undefined ? [] : client.getAgent(agent.id).plugins.list();

/** The agent's own tools, then those of its plugins that are on. */
export async function toolsOf(client: BeavoryClient, agent: AgentInfo): Promise<readonly AgentTool[]> {
  const [own, plugins] = await Promise.all([client.getAgent(agent.id).listTools(), pluginsOf(client, agent)]);
  return [...own, ...plugins.flatMap(({ id, attached, tools }) => attached ? tools.map(tool => ({ ...tool, plugin: id })) : [])];
}

/** Those of `names` the agent still has: the server refuses to turn off a tool that went with its plugin. */
export async function stillThere(client: BeavoryClient, agent: AgentInfo, names: readonly string[]): Promise<readonly string[]> {
  if (!names.length) return names;
  const tools = new Set((await toolsOf(client, agent)).map(({ name }) => name));
  return names.filter(name => tools.has(name));
}
