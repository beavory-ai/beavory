import { useEffect, useState } from "react";
import type { ModelAttemptData, ThreadClient } from "@beavory/client";
import { Badge } from "@/components/ui/badge";
import { Json } from "@/features/chat/code";
import { Box, MessageBox, SystemBox } from "@/features/inspector/box";
import { errorOf } from "@/lib/chat-store";
import { readModelRequest, recordedModelRequest, type ModelRequestView } from "@/lib/model-request";
import type { Run } from "@/lib/run-tree";

/** Runs `read` on the chat a trace belongs to. */
export type ReadThread = <T>(read: (thread: ThreadClient) => Promise<T>) => Promise<T>;
/** `view` is missing while it is read, and when it is not known, which `why` then tells. */
export interface RequestAnswer { view?: ModelRequestView; why?: string; problem?: string }

/** What a model call was given: from the graph's run, or from the chat. */
export function useModelRequest(run: Run | undefined, call: ModelAttemptData | undefined, thread: ReadThread | undefined): RequestAnswer {
  const [answer, setAnswer] = useState<RequestAnswer>({});
  useEffect(() => {
    setAnswer({});
    if (!run || !call) return;
    const known = (view: ModelRequestView | null, why: string) => setAnswer(view ? { view } : { why });
    if (call.purpose === "auxiliary") return setAnswer({ why: "A tool or plugin made this call itself. What it sent is not stored." });
    if (run.graph) return known(recordedModelRequest(run, call), "This run was too large to keep its messages.");
    let current = true;
    thread?.(chat => readModelRequest(chat, call, run.stream.agentId)).then(
      view => { if (current) known(view, "The step before this call is not stored, so its request is not known."); },
      error => { if (current) setAnswer({ problem: errorOf(error).message }); });
    return () => { current = false; };
    // A stored request never changes, and `thread` is another function on each draw.
  }, [call?.id]);
  return answer;
}

export function Prompt({ request: { view, why, problem }, call, run }: { request: RequestAnswer; call: ModelAttemptData; run: Run }) {
  if (problem) return <p role="alert" className="text-destructive">{problem}</p>;
  if (why) return <p className="text-muted-foreground">{why}</p>;
  if (!view) return null;
  const { instructions, messages, tools, options, output, changedBy } = view;
  return (
    <Box title="Prompt" used={call.usage.inputTokens} open>
      {changedBy.length > 0 && (
        <p className="text-muted-foreground">{changedBy.map((id, index) => <span key={id}>{index > 0 && ", "}<code className="font-mono text-xs text-foreground">{id}</code></span>)} may have changed this before it was sent, which is not stored.</p>
      )}
      <SystemBox instructions={instructions} />
      {messages.map(message => <MessageBox key={message.id} message={message} usage={run.usage.get(message.id)} />)}
      {tools.length > 0 && (
        <Box title="Tools" preview={tools.map(({ name }) => name).join(", ")}>
          <ul className="flex flex-wrap gap-1.5">
            {tools.map(({ name, plugin }) => <li key={name} className="min-w-0"><Badge variant="outline" className="max-w-full font-mono font-normal"><span className="truncate">{name}</span>{plugin && <span className="truncate text-muted-foreground">{plugin}</span>}</Badge></li>)}
          </ul>
        </Box>
      )}
      {options && Object.keys(options).length > 0 && <Box title="Model options"><Json only="Pretty" title="Options" value={options} /></Box>}
      {output && <Box title="Required output"><Json only="JSON" title="JSON Schema" value={output.jsonSchema} /></Box>}
    </Box>
  );
}
