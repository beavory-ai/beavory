import type { GraphRunData, ListedStreamData, SnapshotData } from "@beavory/client";
import { lineOf } from "./pretty";

export interface RunTexts { input: string; output: string }
type Message = SnapshotData["state"]["messages"][number];
const MAX_CHARS = 200;

export const textOf = (message: Message | undefined): string => message?.content.flatMap(part => part.type === "text" ? [part.text] : []).join(" ").slice(0, MAX_CHARS) ?? "";

/** What a run was asked and what it answered, each in one line. */
export function textsOf(run: Pick<ListedStreamData, "triggerMessageId" | "outputMessageIds" | "output">, messages: readonly Message[]): RunTexts {
  const answers = messages.filter(({ id, role }) => role === "assistant" && run.outputMessageIds.includes(id));
  return { input: textOf(messages.find(({ id }) => id === run.triggerMessageId)), output: run.output !== null ? lineOf(run.output).slice(0, MAX_CHARS) : textOf(answers.findLast(answer => textOf(answer))) };
}
export const graphTexts = ({ input, state }: Pick<GraphRunData, "input" | "state">): RunTexts => ({ input: lineOf(input).slice(0, MAX_CHARS), output: state ? lineOf(state).slice(0, MAX_CHARS) : "" });
