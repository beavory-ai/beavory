import { useEffect, useRef, useState } from "react";
import type { AgentInfo, ThreadClient } from "@beavory/client";
import type { ChatStore } from "@/lib/chat-store";
import type { Row } from "@/lib/run-list";

/** What `read` answers for each chat of `rows`, by the key of its row; read once, and again when its latest run changed. `read` must stay the same. */
export function useChatReads<T>(store: ChatStore, agents: readonly AgentInfo[], rows: readonly Row[], read: (thread: ThreadClient) => Promise<T>): ReadonlyMap<string, T> {
  const [answers, setAnswers] = useState<ReadonlyMap<string, T>>(new Map()), asked = useRef(new Map<string, string>());
  useEffect(() => {
    for (const { key, owner, status, run } of rows) {
      const agent = agents.find(({ id }) => id === owner), mark = "runId" in run ? "" : JSON.stringify([run.id, status]);
      // A run at work has more to read each time.
      if (!agent || (asked.current.get(key) === mark && status !== "running")) continue;
      asked.current.set(key, mark);
      store.read(agent, key, read).then(
        // A later question may have been answered first.
        answer => { if (asked.current.get(key) === mark) setAnswers(now => new Map(now).set(key, answer)); },
        // Asked again with the next list.
        () => { if (asked.current.get(key) === mark) asked.current.delete(key); });
    }
  }, [store, agents, rows, read]);
  return answers;
}
