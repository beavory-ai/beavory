import { useEffect, useRef, useState } from "react";
import type { AgentInfo } from "@beavory/client";
import { chatTotals, type ChatTotals } from "@/lib/chat-rows";
import type { ChatStore } from "@/lib/chat-store";
import { readAll } from "@/lib/read-all";
import type { Row } from "@/lib/run-list";

/** What each chat of `rows` holds, by the key of its row; read once, and again when its latest run changed. */
export function useChatTotals(store: ChatStore, agents: readonly AgentInfo[], rows: readonly Row[]): ReadonlyMap<string, ChatTotals> {
  const [totals, setTotals] = useState<ReadonlyMap<string, ChatTotals>>(new Map()), asked = useRef(new Map<string, string>());
  useEffect(() => {
    for (const { key, owner, status, run } of rows) {
      const agent = agents.find(({ id }) => id === owner), mark = "runId" in run ? "" : JSON.stringify([run.id, status]);
      if (!agent || asked.current.get(key) === mark) continue;
      asked.current.set(key, mark);
      store.read(agent, key, async thread => { const [streams, { state }] = await Promise.all([readAll(options => thread.listStreams(options)), thread.snapshot()]); return chatTotals(streams, state.messages); }).then(
        // A later question may have been answered first.
        read => { if (asked.current.get(key) === mark) setTotals(now => new Map(now).set(key, read)); },
        // Asked again with the next list.
        () => { if (asked.current.get(key) === mark) asked.current.delete(key); });
    }
  }, [store, agents, rows]);
  return totals;
}
