import { useCallback } from "react";
import { BotIcon } from "lucide-react";
import type { AgentInfo, BeavoryClient } from "@beavory/client";
import { EmptyState } from "@/components/empty-state";
import { KindIcon, StatusIcon, statusName } from "@/components/marks";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Problem } from "@/features/evals/parts";
import { usePolled } from "@/hooks/use-polled";
import { time } from "@/lib/format";
import { statusOf } from "@/lib/runs";

/** The agents of the server, to choose the one to chat with. */
export function AgentList({ client, agents, onOpen }: { client: BeavoryClient; agents: readonly AgentInfo[]; onOpen: (agentId: string) => void }) {
  const { value: runs, problem } = usePolled(useCallback(async () => new Map(await Promise.all(agents.filter(({ links }) => links.sessions).map(
    async ({ id }) => [id, (await client.getAgent(id).listStreams({ limit: 1 })).items[0]] as const))), [client, agents]));
  if (!agents.length) return <EmptyState icon={BotIcon} title="This server has no agents">Register one with <code>agents</code> or <code>controllers</code>, then restart the server.</EmptyState>;
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <Problem>{problem}</Problem>
      <Table>
        <TableHeader><TableRow><TableHead>Agent</TableHead><TableHead>Model</TableHead><TableHead>Instructions</TableHead><TableHead>Last run</TableHead></TableRow></TableHeader>
        <TableBody>
          {agents.map(({ id, model, instructions }) => {
            const run = runs?.get(id), status = run && statusOf(run);
            return (
              <TableRow key={id} className="cursor-pointer" onClick={() => onOpen(id)}>
                <TableCell><span className="flex items-center gap-2"><KindIcon kind="agent" /><button type="button" className="max-w-64 truncate rounded-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/50">{id}</button></span></TableCell>
                <TableCell>{model.modelId}</TableCell>
                <TableCell className="max-w-96 truncate text-muted-foreground">{instructions.sections.map(({ content }) => content).join(" ").trim() || "–"}</TableCell>
                <TableCell className="text-muted-foreground">{status ? <span className="flex items-center gap-2"><StatusIcon status={status} />{statusName(status)}, {time(run.startedAt)}</span> : "–"}</TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}
