import type { AgentInfo } from "@beavory/client";

/** Why some agents of the server are missing from a list of runs. */
export function NotStored({ agents }: { agents: readonly AgentInfo[] }) {
  const ids = agents.filter(({ links }) => links.sessions === undefined).map(({ id }) => id);
  return ids.length > 0 && <p className="text-muted-foreground">Agents without a Controller store no runs: {ids.join(", ")}.</p>;
}
