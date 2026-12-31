import { useEffect, useRef, useState } from "react";
import type { AgentInfo } from "@beavory/client";
import type { ChatStore } from "@/lib/chat-store";
import type { Row } from "@/lib/run-list";
import { graphTexts, textsOf, type RunTexts } from "@/lib/run-texts";

/** The input and output of each run by the key of its row. A run of an agent keeps them in its chat, which is read once, and again when the run changed. */
export function useRunTexts(store: ChatStore, agents: readonly AgentInfo[], rows: readonly Row[] | undefined): ReadonlyMap<string, RunTexts> {
  const [texts, setTexts] = useState<ReadonlyMap<string, RunTexts>>(new Map()), asked = useRef(new Set<string>());
  useEffect(() => {
    const chats = new Map<string, { agent: AgentInfo; threadId: string; rows: { row: Row; mark: string }[] }>();
    for (const row of rows ?? []) {
      const agent = agents.find(({ id }) => id === row.owner);
      if ("runId" in row.run || !agent) continue;
      const mark = JSON.stringify([row.key, row.status]), { threadId } = row.run, key = JSON.stringify([agent.id, threadId]);
      if (asked.current.has(mark)) continue;
      asked.current.add(mark);
      const chat = chats.get(key) ?? { agent, threadId, rows: [] };
      chat.rows.push({ row, mark });
      chats.set(key, chat);
    }
    for (const { agent, threadId, rows } of chats.values()) void store.read(agent, threadId, thread => thread.snapshot()).then(
      ({ state }) => setTexts(now => new Map([...now, ...rows.map(({ row }) => [row.key, textsOf(row.run as Exclude<Row["run"], { runId: string }>, state.messages)] as const)])),
      // Asked again with the next list.
      () => { for (const { mark } of rows) asked.current.delete(mark); });
  }, [store, agents, rows]);
  return new Map([...texts, ...(rows ?? []).flatMap(({ key, run }) => "runId" in run ? [[key, graphTexts(run)] as const] : [])]);
}
