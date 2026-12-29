import type { GraphRunData, ListedStreamData, SnapshotData } from "@beavory/client";
import { json } from "./format";

export interface RunTexts { input: string; output: string }
type Message = SnapshotData["state"]["messages"][number];
const MAX_CHARS = 200;

const textOf = (message: Message | undefined): string => message?.content.flatMap(part => part.type === "text" ? [part.text] : []).join(" ").slice(0, MAX_CHARS) ?? "";

/** What a run was asked and what it answered, each in one line. */
export function textsOf(run: Pick<ListedStreamData, "triggerMessageId" | "outputMessageIds" | "output">, messages: readonly Message[]): RunTexts {
  const answers = messages.filter(({ id, role }) => role === "assistant" && run.outputMessageIds.includes(id));
  return { input: textOf(messages.find(({ id }) => id === run.triggerMessageId)), output: run.output !== null ? json(run.output, 0).slice(0, MAX_CHARS) : textOf(answers.findLast(answer => textOf(answer))) };
}
export const graphTexts = ({ input, state }: Pick<GraphRunData, "input" | "state">): RunTexts => ({ input: json(input, 0).slice(0, MAX_CHARS), output: state ? json(state, 0).slice(0, MAX_CHARS) : "" });
