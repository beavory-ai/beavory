import type { JsonObject, State } from "@beavory/client";

/** Core marks the message it adds to ask the model for a valid output again. */
const REPAIR_KEY = "beavoryOutputRepair";

type Message = State["messages"][number];
export type Part = Message["content"][number];
export interface ToolPart {
  type: "tool";
  id: string;
  name: string;
  /** Missing while the model still writes them. */
  arguments: JsonObject | undefined;
  /** An earlier run's messages do not say how a tool ended: `finished` has a result, which may be a refusal, `none` has not. */
  status: State["tools"][number]["status"] | "finished" | "none";
  result: readonly Part[] | null;
  error: { code: string; message: string } | null;
}
export type AnswerPart = Exclude<Part, { type: "tool-call" }> | ToolPart;
export type Entry =
  | { kind: "user"; id: string; parts: readonly Part[] }
  | { kind: "answer"; id: string; messageIds: string[]; parts: AnswerPart[] };

/** A chat as people read it: one answer for all the model calls between two user messages, with each result inside its call. */
export function transcript({ messages, tools }: Pick<State, "messages" | "tools">): Entry[] {
  const results = new Map(messages.flatMap(message => message.toolCallId ? [[message.toolCallId, message.content] as const] : []));
  const live = new Map(tools.map(tool => [tool.toolCallId, tool]));
  const entries: Entry[] = [];
  for (const { id, role, content, metadata } of messages) {
    if (role === "user" && !metadata?.[REPAIR_KEY]) entries.push({ kind: "user", id, parts: content });
    if (role !== "assistant") continue;
    let answer = entries.at(-1);
    if (answer?.kind !== "answer") entries.push(answer = { kind: "answer", id, messageIds: [], parts: [] });
    answer.messageIds.push(id);
    for (const part of content) {
      if (part.type !== "tool-call") { answer.parts.push(part); continue; }
      const tool = live.get(part.toolCallId), result = results.get(part.toolCallId) ?? tool?.result?.content ?? null;
      answer.parts.push({
        type: "tool", id: part.toolCallId, name: part.toolName, arguments: part.arguments, result,
        status: tool?.status ?? (result ? "finished" : "none"), error: tool?.error ?? null,
      });
    }
  }
  return entries;
}
