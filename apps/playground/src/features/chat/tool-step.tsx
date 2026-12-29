import { memo } from "react";
import { CheckIcon, CircleDashedIcon, HandIcon, WrenchIcon, XIcon, type LucideIcon } from "lucide-react";
import { TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceDescription, TraceIcon, TraceTitle } from "@/components/ui/trace";
import { Json } from "@/features/chat/code";
import { Media } from "@/features/chat/media";
import type { ToolPart } from "@/lib/transcript";

const STATUS: Readonly<Record<ToolPart["status"], { label: string; icon: LucideIcon; tone?: string }>> = {
  none: { label: "no result", icon: CircleDashedIcon },
  finished: { label: "finished", icon: CheckIcon },
  pending: { label: "waiting", icon: CircleDashedIcon },
  running: { label: "running", icon: WrenchIcon },
  resuming: { label: "continuing", icon: WrenchIcon },
  suspended: { label: "needs an answer", icon: HandIcon },
  succeeded: { label: "done", icon: CheckIcon, tone: "text-success" },
  failed: { label: "failed", icon: XIcon, tone: "text-destructive" },
  denied: { label: "denied", icon: XIcon, tone: "text-destructive" },
  cancelled: { label: "stopped", icon: XIcon },
  interrupted: { label: "cut off", icon: XIcon, tone: "text-destructive" },
};

export function ToolStep({ tool }: { tool: ToolPart }) {
  const { label, icon: Icon, tone } = STATUS[tool.status];
  return (
    <TraceCollapsible data-tool={tool.name}>
      <TraceCollapsibleTrigger>
        <TraceIcon className={tone}><Icon /></TraceIcon>
        <TraceTitle className="font-mono text-foreground">{tool.name}</TraceTitle>
        <TraceDescription className={tone ?? "text-muted-foreground"}>{label}</TraceDescription>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent className="flex flex-col gap-2">
        <Json title="Arguments" value={tool.arguments ?? {}} />
        {tool.error && <p className="text-destructive"><code>{tool.error.code}</code> {tool.error.message}</p>}
        {tool.result?.map((part, index) => part.type === "text" ? <TextResult key={index} text={part.text} />
          : part.type === "data" ? <Json key={index} title="Result" value={part.data} />
            : "mediaType" in part ? <Media key={index} {...part} /> : null)}
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}

/** Parsed once, not with each word of the answer below it. */
const TextResult = memo(function TextResult({ text }: { text: string }) { return <Json title="Result" value={readable(text)} />; });
/** Tools often answer JSON as text; indented it can be read. */
function readable(text: string): unknown {
  if (!/^\s*[[{]/.test(text)) return text;
  try { return JSON.parse(text); } catch { return text; }
}
