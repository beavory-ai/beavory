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

const isStep = (part: AnswerPart) => part.type === "tool" || part.type === "reasoning";

/** The last thing the agent said, and the work around it: thoughts, tools and what it said between them. */
export function splitAnswer(parts: readonly AnswerPart[]): { steps: AnswerPart[]; answer: AnswerPart[] } {
  const shown = parts.filter(part => !("text" in part) || part.text);
  const end = shown.findLastIndex(part => !isStep(part)) + 1, start = shown.slice(0, end).findLastIndex(isStep) + 1;
  return { steps: [...shown.slice(0, start), ...shown.slice(end)], answer: shown.slice(start, end) };
}

/** `active`: the agent is at these steps now. */
export function stepsTitle(steps: readonly AnswerPart[], active: boolean): string {
  const tools = steps.filter(step => step.type === "tool"), having = (...states: ToolPart["status"][]) => tools.filter(tool => states.includes(tool.status));
  const count = (number: number) => `${number} tool${number === 1 ? "" : "s"}`;
  const asked = having("suspended"), running = having("running", "resuming");
  if (asked.length) return `${asked.length === 1 ? asked[0]!.name : count(asked.length)} ${asked.length === 1 ? "needs" : "need"} an answer`;
  if (active) return running.length ? `Running ${running.length === 1 ? running[0]!.name : count(running.length)}` : steps.at(-1)?.type === "reasoning" ? "Thinking" : "Working";
  const done = [steps.some(step => step.type === "reasoning") && "thought", tools.length > 0 && `used ${count(tools.length)}`].filter(Boolean).join(" and ");
  const bad = (["failed", "denied", "interrupted"] as const).flatMap(status => having(status).length ? [`${having(status).length} ${status === "interrupted" ? "cut off" : status}`] : []);
  return [done.charAt(0).toUpperCase() + done.slice(1), ...bad].join(", ");
}
