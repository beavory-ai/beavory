import { useEffect, useState } from "react";
import type { AgentInfo, BeavoryClient, ToolInfo } from "@beavory/client";
import { TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger, TraceTitle } from "@/components/ui/trace";
import { Code, Json } from "@/features/chat/code";
import { errorOf } from "@/lib/chat-store";

const LIMITS = [["maxTurns", "Turns"], ["maxModelAttempts", "Model calls"], ["maxToolCalls", "Tool calls"], ["outputRetries", "Output retries"]] as const;

export function AgentPanel({ client, agent }: { client: BeavoryClient; agent: AgentInfo }) {
  const [tools, setTools] = useState<readonly ToolInfo[] | null>(null), [problem, setProblem] = useState("");
  useEffect(() => {
    let current = true;
    setTools(null); setProblem("");
    client.getAgent(agent.id).listTools().then(list => { if (current) setTools(list); }, error => { if (current) setProblem(errorOf(error).message); });
    return () => { current = false; };
  }, [client, agent]);
  return (
    <div className="flex flex-col gap-6 text-sm">
      <Section title="Model"><p className="font-mono wrap-anywhere">{agent.model.providerId}/{agent.model.modelId}</p></Section>
      <Section title="Tools">
        {problem && <p role="alert" className="text-destructive">{problem}</p>}
        {tools?.length === 0 && <p className="text-muted-foreground">This agent has no tools of its own.</p>}
        {tools?.map(tool => (
          <TraceCollapsible key={tool.name}>
            <TraceCollapsibleTrigger><TraceTitle className="font-mono text-foreground">{tool.name}</TraceTitle></TraceCollapsibleTrigger>
            <TraceCollapsibleContent className="flex flex-col gap-2">
              <p>{tool.description}</p>
              <Json title="Input" value={tool.inputJsonSchema} />
              {tool.outputJsonSchema && <Json title="Output" value={tool.outputJsonSchema} />}
            </TraceCollapsibleContent>
          </TraceCollapsible>
        ))}
        <p className="text-xs text-muted-foreground">Tools added by plugins are not listed yet.</p>
      </Section>
      <Section title="Instructions">
        {agent.instructions.sections.length === 0 && <p className="text-muted-foreground">None</p>}
        {agent.instructions.sections.map(section => <Code key={section.id} title={section.id} value={section.content} />)}
      </Section>
      <Section title="Limits of a run">
        <dl className="grid grid-cols-[1fr_auto] gap-1">
          {LIMITS.map(([key, label]) => <div key={key} className="contents"><dt className="text-muted-foreground">{label}</dt><dd className="tabular-nums">{agent.limits[key]}</dd></div>)}
        </dl>
      </Section>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return <section className="flex min-w-0 flex-col gap-2"><h3 className="font-semibold">{title}</h3>{children}</section>;
}
