import { memo } from "react";
import { CheckIcon, CircleDashedIcon, HandIcon, LoaderIcon, XIcon } from "lucide-react";
import { Terminal } from "@/components/ai-elements/terminal";
import { Tool, ToolContent, ToolHeader } from "@/components/ai-elements/tool";
import { Json } from "@/features/chat/code";
import { Media } from "@/features/chat/media";
import { terminalOf } from "@/lib/terminal";
import type { ToolPart } from "@/lib/transcript";

const RUNNING = <LoaderIcon className="animate-spin motion-reduce:animate-none" />, WAITING = <CircleDashedIcon />;
const DONE = <CheckIcon />, BAD = <XIcon className="text-destructive" />;
const STATUS: Readonly<Record<ToolPart["status"], { label: string; icon: React.ReactNode }>> = {
  none: { label: "no result", icon: WAITING },
  finished: { label: "finished", icon: DONE },
  pending: { label: "waiting", icon: WAITING },
  running: { label: "running", icon: RUNNING },
  resuming: { label: "continuing", icon: RUNNING },
  suspended: { label: "needs an answer", icon: <HandIcon /> },
  succeeded: { label: "done", icon: DONE },
  failed: { label: "failed", icon: BAD },
  denied: { label: "denied", icon: BAD },
  cancelled: { label: "stopped", icon: <XIcon /> },
  interrupted: { label: "cut off", icon: BAD },
};

export function ToolStep({ tool }: { tool: ToolPart }) {
  const { label, icon } = STATUS[tool.status], terminal = terminalOf(tool);
  return (
    <Tool key={terminal ? "terminal" : "tool"} data-tool={tool.name} defaultOpen={terminal !== null}>
      <ToolHeader name={tool.name} status={label} icon={icon} />
      <ToolContent>
        {terminal ? <Terminal {...terminal} isStreaming={tool.status === "running"} /> : <>
          <Json title="Input" value={tool.arguments ?? {}} />
          {tool.result?.map((part, index) => part.type === "text" ? <TextResult key={index} text={part.text} />
            : part.type === "data" ? <Json key={index} title="Output" value={part.data} />
              : "mediaType" in part ? <Media key={index} {...part} /> : null)}
        </>}
        {tool.error && <p className="wrap-anywhere text-destructive"><code>{tool.error.code}</code> {tool.error.message}</p>}
      </ToolContent>
    </Tool>
  );
}

/** Parsed once, not with each word of the answer below it. */
const TextResult = memo(function TextResult({ text }: { text: string }) { return <Json title="Output" value={readable(text)} />; });
/** Tools often answer JSON as text; indented it can be read. */
function readable(text: string): unknown {
  if (!/^\s*[[{]/.test(text)) return text;
  try { return JSON.parse(text); } catch { return text; }
}
