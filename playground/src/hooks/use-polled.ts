import { useCallback, useEffect, useRef, useState } from "react";
import { errorOf } from "@/lib/chat-store";

const POLL_MS = 5_000;

/** What `read` answers, asked again every few seconds while somebody looks. `read` must stay the same until its question changes. */
export function usePolled<T>(read: () => Promise<T>, everyMs = POLL_MS): { value: T | null; problem: string; refresh: () => Promise<void> } {
  const [answer, setAnswer] = useState<{ of: () => Promise<T>; value: T } | null>(null), [problem, setProblem] = useState("");
  const asked = useRef(0);
  const refresh = useCallback(async () => {
    // Only the last question counts: answers may arrive in another order.
    const turn = ++asked.current, last = () => turn === asked.current;
    try { const value = await read(); if (last()) { setAnswer({ of: read, value }); setProblem(""); } }
    catch (error) { if (last()) setProblem(errorOf(error).message); }
  }, [read]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>, stopped = false;
    const next = async () => {
      if (!document.hidden) await refresh();
      if (!stopped) timer = setTimeout(next, everyMs);
    };
    void next();
    return () => { stopped = true; asked.current++; clearTimeout(timer); };
  }, [refresh, everyMs]);
  return { value: answer?.of === read ? answer.value : null, problem, refresh };
}
