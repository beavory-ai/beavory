import { useState } from "react";
import type { ModelAttemptData, ThreadClient } from "@beavory/client";
import { ChevronRightIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Code, Json } from "@/features/chat/code";
import { Media } from "@/features/chat/media";
import { errorOf } from "@/lib/chat-store";
import { json, tokens } from "@/lib/format";
import { readModelRequest, type ModelRequestView } from "@/lib/model-request";

/** Runs `read` on the chat a trace belongs to. */
export type ReadThread = <T>(read: (thread: ThreadClient) => Promise<T>) => Promise<T>;
const ROLES = { system: "System", user: "User", assistant: "Agent", tool: "Tool result" } as const;
const MAX_PREVIEW_CHARS = 160;

/** A button that opens what this model call was given. */
export function ModelRequest({ call, agentId, thread }: { call: ModelAttemptData; agentId: string; thread: ReadThread }) {
  const [open, setOpen] = useState(false), [view, setView] = useState<ModelRequestView | null>(), [problem, setProblem] = useState("");
  const show = async () => {
    setOpen(true); setProblem("");
    if (!view) try { setView(await thread(chat => readModelRequest(chat, call, agentId))); } catch (error) { setProblem(errorOf(error).message); }
  };
  if (call.purpose === "auxiliary") return <p className="text-muted-foreground">A tool or plugin made this call itself. What it sent is not stored.</p>;
  return (
    <>
      <Button variant="outline" size="xs" className="self-start" onClick={() => void show()}>What the model saw</Button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent className="data-[side=right]:w-[92%] data-[side=right]:sm:max-w-2xl">
          <SheetHeader className="border-b pr-12">
            <SheetTitle className="text-sm">What the model saw</SheetTitle>
            <SheetDescription><span className="font-mono text-xs">{call.modelId}</span>{call.usage.inputTokens !== null && `, ${tokens(call.usage.inputTokens)} tokens in`}</SheetDescription>
          </SheetHeader>
          <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-4 pb-4 text-sm">
            {problem && <p role="alert" className="text-destructive">{problem}</p>}
            {view === null && <p className="text-muted-foreground">The step before this call is not stored, so its request is not known.</p>}
            {view && <Request view={view} />}
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}

function Request({ view: { instructions, messages, tools, options, output, changedBy } }: { view: ModelRequestView }) {
  return (
    <>
      <p className="text-muted-foreground">
        {changedBy.length > 0
          ? <>Read from the step stored before the call. {changedBy.map((id, index) => <span key={id}>{index > 0 && ", "}<code className="font-mono text-xs text-foreground">{id}</code></span>)} may have changed it after that, which is not stored.</>
          : "Read from the step stored before the call."}
      </p>
      <Part title="Instructions" count={instructions.length}>
        {instructions.map(({ from, id, content }) => <Code key={from + id} title={`${from === "agent" ? "Agent" : "This chat"}: ${id}`} value={content} />)}
      </Part>
      <Part title="Messages" count={messages.length}>
        <ol className="divide-y rounded-lg border">{messages.map(message => <li key={message.id}><Message message={message} /></li>)}</ol>
      </Part>
      <Part title="Tools" count={tools.length}>
        <ul className="flex flex-wrap gap-1.5">
          {tools.map(({ name, plugin }) => <li key={name} className="min-w-0"><Badge variant="outline" className="max-w-full font-mono font-normal"><span className="truncate">{name}</span>{plugin && <span className="truncate text-muted-foreground">{plugin}</span>}</Badge></li>)}
        </ul>
      </Part>
      {options && <Part title="Model options"><Json title="Options" value={options} /></Part>}
      {output && <Part title="Required output"><Json title="Schema" value={output.jsonSchema} /></Part>}
    </>
  );
}

function Part({ title, count, children }: { title: string; count?: number; children: React.ReactNode }) {
  return (
    <section aria-label={title} className="flex min-w-0 flex-col gap-2">
      <h4 className="font-medium">{title}{count !== undefined && <span className="ml-2 font-normal text-muted-foreground tabular-nums">{count}</span>}</h4>
      {count === 0 ? <p className="text-muted-foreground">None</p> : children}
    </section>
  );
}

type MessageData = ModelRequestView["messages"][number];
/** One line for each message, since a long chat has hundreds. */
function Message({ message: { role, content } }: { message: MessageData }) {
  return (
    <Collapsible>
      <CollapsibleTrigger className="group/message flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50">
        <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-panel-open/message:rotate-90" />
        <span className="w-20 shrink-0 text-xs font-medium">{ROLES[role]}</span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{content.map(preview).join(" ")}</span>
      </CollapsibleTrigger>
      <CollapsibleContent className="flex min-w-0 flex-col gap-2 px-3 pb-3">{content.map((part, index) => <Content key={index} part={part} />)}</CollapsibleContent>
    </Collapsible>
  );
}

type ContentPart = MessageData["content"][number];
function preview(part: ContentPart): string {
  switch (part.type) {
    case "text": case "reasoning": return part.text.slice(0, MAX_PREVIEW_CHARS);
    case "tool-call": return `Calls ${part.toolName}`;
    case "data": return json(part.data).slice(0, MAX_PREVIEW_CHARS);
    default: return part.mediaType;
  }
}
function Content({ part }: { part: ContentPart }) {
  switch (part.type) {
    case "text": return <Code title="Text" value={part.text} />;
    case "reasoning": return <Code title="Reasoning" value={part.text} />;
    case "tool-call": return <Json title={`Calls ${part.toolName}`} value={part.arguments} />;
    case "data": return <Json title="Data" value={part.data} />;
    default: return <Media {...part} />;
  }
}
