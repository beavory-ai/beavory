import { useEffect, useState } from "react";
import type { ModelAttemptData, ThreadClient } from "@beavory/client";
import { ChevronRightIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Json, PlainText, Titled } from "@/features/chat/code";
import { Markdown } from "@/features/chat/markdown";
import { Media } from "@/features/chat/media";
import { Pretty } from "@/features/chat/pretty";
import { errorOf } from "@/lib/chat-store";
import { json } from "@/lib/format";
import { readModelRequest, recordedModelRequest, type ModelRequestView } from "@/lib/model-request";
import type { Run } from "@/lib/run-tree";
import type { Part as ContentPart } from "@/lib/transcript";

/** Runs `read` on the chat a trace belongs to. */
export type ReadThread = <T>(read: (thread: ThreadClient) => Promise<T>) => Promise<T>;
const ROLES = { system: "System", user: "User", assistant: "Agent", tool: "Tool result" } as const;
const MAX_PREVIEW_CHARS = 160;

const FROM_TOOL = <p className="text-muted-foreground">A tool or plugin made this call itself. What it sent is not stored.</p>;

/** The same for a call in a graph node, which the graph's run holds. */
export function RecordedModelRequest({ call, run }: { call: ModelAttemptData; run: Run }) {
  if (call.purpose === "auxiliary") return FROM_TOOL;
  const view = recordedModelRequest(run, call);
  return view ? <Request view={view} /> : <p className="text-muted-foreground">This run was too large to keep its messages.</p>;
}

/** What this model call was given. Mount it again for another call. */
export function ModelRequest({ call, agentId, thread }: { call: ModelAttemptData; agentId: string; thread: ReadThread }) {
  const [view, setView] = useState<ModelRequestView | null>(), [problem, setProblem] = useState("");
  useEffect(() => {
    if (call.purpose === "auxiliary") return;
    let current = true;
    thread(chat => readModelRequest(chat, call, agentId)).then(read => { if (current) setView(read); }, error => { if (current) setProblem(errorOf(error).message); });
    return () => { current = false; };
    // A stored request never changes, and `thread` is another function on each draw.
  }, [call.id]);
  if (call.purpose === "auxiliary") return FROM_TOOL;
  if (problem) return <p role="alert" className="text-destructive">{problem}</p>;
  if (view === null) return <p className="text-muted-foreground">The step before this call is not stored, so its request is not known.</p>;
  return view && <Request view={view} />;
}

function Request({ view: { instructions, messages, tools, options, output, changedBy } }: { view: ModelRequestView }) {
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {changedBy.length > 0 && (
        <p className="text-muted-foreground">{changedBy.map((id, index) => <span key={id}>{index > 0 && ", "}<code className="font-mono text-xs text-foreground">{id}</code></span>)} may have changed this before it was sent, which is not stored.</p>
      )}
      <Part title="Instructions" count={instructions.length}>
        {instructions.map(({ from, id, content }) => <PlainText key={from + id} title={`${from === "agent" ? "Agent" : "This chat"}: ${id}`} value={content} />)}
      </Part>
      <Part title="Messages" count={messages.length}>
        <Messages messages={messages} />
      </Part>
      <Part title="Tools" count={tools.length}>
        <ul className="flex flex-wrap gap-1.5">
          {tools.map(({ name, plugin }) => <li key={name} className="min-w-0"><Badge variant="outline" className="max-w-full font-mono font-normal"><span className="truncate">{name}</span>{plugin && <span className="truncate text-muted-foreground">{plugin}</span>}</Badge></li>)}
        </ul>
      </Part>
      {options && <Json title="Model options" value={options} />}
      {output && <Json schema title="Required output" value={output.jsonSchema} />}
    </div>
  );
}

function Part({ title, count, children }: { title: string; count: number; children: React.ReactNode }) {
  return (
    <section aria-label={title} className="flex min-w-0 flex-col gap-2">
      <h5 className="text-xs font-medium text-muted-foreground">{title}<span className="ml-2 font-normal tabular-nums">{count}</span></h5>
      {count === 0 ? <p className="text-muted-foreground">None</p> : children}
    </section>
  );
}

type StoredMessage = ModelRequestView["messages"][number];

export function Messages({ messages }: { messages: readonly StoredMessage[] }) {
  return <ol aria-label="Messages" className="divide-y rounded-lg border">{messages.map(message => <li key={message.id}><MessageLine message={message} /></li>)}</ol>;
}

/** One line for each message, since a long chat has hundreds. */
function MessageLine({ message }: { message: StoredMessage }) {
  // The thoughts stand for a message only when it says nothing else.
  const { role, content } = message, said = content.filter(({ type }) => type !== "reasoning");
  return (
    <Collapsible>
      <CollapsibleTrigger className="group/message flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50">
        <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-panel-open/message:rotate-90" />
        <span className="w-20 shrink-0 text-xs font-medium">{ROLES[role]}</span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{(said.length ? said : content).map(preview).join(" ")}</span>
      </CollapsibleTrigger>
      <CollapsibleContent className="min-w-0 px-3 pb-3"><Message message={message} /></CollapsibleContent>
    </Collapsible>
  );
}

/** A message to read, as Beavory stores it, or as the provider sent it. */
export function Message({ message }: { message: StoredMessage }) {
  const { role, content, providerState } = message;
  return <Json title={ROLES[role]} value={message} provider={providerState} pretty={<div className="flex min-w-0 flex-col gap-4">{content.map((part, index) => <Content key={index} part={part} answer={role === "assistant"} />)}</div>} />;
}

/** A part of a message in one line. */
export function preview(part: ContentPart): string {
  switch (part.type) {
    case "text": case "reasoning": return part.text.slice(0, MAX_PREVIEW_CHARS);
    case "tool-call": return `Calls ${part.toolName}`;
    case "data": return json(part.data, 0).slice(0, MAX_PREVIEW_CHARS);
    default: return part.mediaType;
  }
}
function Content({ part, answer }: { part: ContentPart; answer: boolean }) {
  switch (part.type) {
    case "text": return answer ? <Titled title="Answer" value={part.text}><Markdown text={part.text} /></Titled> : <Pretty value={part.text} />;
    case "reasoning": return <Titled title="Reasoning" value={part.text}><div className="border-l pl-3 text-muted-foreground"><Markdown text={part.text} /></div></Titled>;
    case "tool-call": return <Json title={`Calls ${part.toolName}`} value={part.arguments} />;
    case "data": return <Json title="Data" value={part.data} />;
    default: return <Media {...part} />;
  }
}
