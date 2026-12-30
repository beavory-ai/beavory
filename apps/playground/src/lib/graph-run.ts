import type { BeavoryClient, GraphRunData, JsonValue } from "@beavory/client";

type Run = Pick<GraphRunData, "graphId" | "runId" | "scope" | "interrupts">;
export type Continuation = { resume: { runId: string; answers: { interrupt: { id: string }; value: JsonValue }[] } } | { recover: { runId: string } };

/** An interrupt id is unique inside its run only, and a run id inside its graph. */
export const keyOf = ({ graphId, runId }: Pick<Run, "graphId" | "runId">, interruptId = ""): string => JSON.stringify([graphId, runId, interruptId]);

/** Resolves once the run goes on. The server finishes it by itself. */
export async function startGraph(client: BeavoryClient, { graphId, scope }: Pick<Run, "graphId" | "scope">, input: Continuation): Promise<void> {
  for await (const _started of await client.getGraph(graphId).stream(input, { scope })) break;
}

/** The answers given on this page to graphs that still have other questions. */
export const GIVEN = new Map<string, JsonValue>();

/** A graph takes the answers to all of its questions at once, so `given` keeps them until the last one, which `go` sends. */
export async function answerGraph(client: BeavoryClient, given: Map<string, JsonValue>, run: Run, interruptId: string, value: JsonValue, go: (input: Continuation) => Promise<void> = input => startGraph(client, run, input)): Promise<void> {
  given.set(keyOf(run, interruptId), value);
  if (!run.interrupts.every(({ id }) => given.has(keyOf(run, id)))) return;
  const answers = run.interrupts.map(({ id }) => ({ interrupt: { id }, value: given.get(keyOf(run, id))! }));
  // Whether it works or not: one of them may be the wrong one, so each can be given again.
  for (const { id } of run.interrupts) given.delete(keyOf(run, id));
  await go({ resume: { runId: run.runId, answers } });
}
