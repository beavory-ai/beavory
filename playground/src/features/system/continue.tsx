import { useState } from "react";
import type { AgentInfo, BeavoryClient } from "@beavory/client";
import { Button } from "@/components/ui/button";
import { errorOf, type ChatStore } from "@/lib/chat-store";
import { startGraph } from "@/lib/graph-run";
import type { Row } from "@/lib/run-list";

const GRAPH_RUN_CONFLICT = "GraphRunConflict";

export const continueRun = (client: BeavoryClient, store: ChatStore, agents: readonly AgentInfo[], { owner, run }: Row): Promise<unknown> =>
  "runId" in run ? startGraph(client, run, { recover: { runId: run.runId } }) : store.recover(agents.find(({ id }) => id === owner)!, run);

/** Goes on with a run whose server stopped. */
export function Continue({ onContinue }: { onContinue: () => Promise<void> }) {
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState("");
  const run = async () => {
    setBusy(true); setProblem("");
    try { await onContinue(); } catch (error) { const { code, message } = errorOf(error); setProblem(code === GRAPH_RUN_CONFLICT ? "Someone else continued this run, or it ended." : message); } finally { setBusy(false); }
  };
  return (
    <div className="flex flex-col gap-2">
      <p>The server stopped during this run. Finished steps do not run again. A tool that was cut off runs again only if it can recover.</p>
      {problem && <p role="alert" className="text-destructive">{problem}</p>}
      <Button size="sm" className="self-start" disabled={busy} onClick={() => void run()}>Continue</Button>
    </div>
  );
}
