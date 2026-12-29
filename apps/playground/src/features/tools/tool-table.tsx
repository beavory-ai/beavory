import { Fragment, useEffect, useState } from "react";
import { ChevronRightIcon } from "lucide-react";
import type { AgentInfo, BeavoryClient, JsonObject, ToolInfo } from "@beavory/client";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Json } from "@/features/chat/code";
import { errorOf } from "@/lib/chat-store";
import { schemaFields } from "@/lib/schema-fields";

const SCHEMAS = [
  ["Input schema", "inputJsonSchema"], ["Output schema", "outputJsonSchema"], ["Progress schema", "progressJsonSchema"],
  ["Context schema", "contextJsonSchema"], ["Schema of what it asks", "payloadJsonSchema"], ["Schema of the answer", "responseJsonSchema"],
] as const;

/** The tools of every agent on the server. */
export function ToolsPage({ client, agents }: { client: BeavoryClient; agents: readonly AgentInfo[] }) {
  return (
    <div className="flex w-full flex-col gap-6 p-4 text-sm">
      <p className="text-muted-foreground">What each agent on this server can call. Tools added by plugins are not listed yet.</p>
      {agents.map(agent => (
        <section key={agent.id} className="flex min-w-0 flex-col gap-2">
          <h3 className="font-medium">{agent.id}</h3>
          <ToolTable client={client} agent={agent} />
        </section>
      ))}
    </div>
  );
}

/** `narrow` keeps input and output inside the opened row, for a side panel. */
export function ToolTable({ client, agent, narrow = false }: { client: BeavoryClient; agent: AgentInfo; narrow?: boolean }) {
  const { tools, problem } = useTools(client, agent);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = (name: string) => setOpen(now => { const next = new Set(now); if (!next.delete(name)) next.add(name); return next; });
  if (problem) return <p role="alert" className="text-destructive">{problem}</p>;
  if (!tools) return null;
  if (!tools.length) return <p className="text-muted-foreground">This agent has no tools of its own.</p>;
  return (
    <div className="min-w-0 rounded-md border">
      <Table className={narrow ? "table-fixed" : "min-w-3xl table-fixed"}>
        <TableHeader>
          <TableRow>
            <TableHead className={narrow ? "w-1/2" : "w-1/5"}>Tool</TableHead>
            <TableHead>Description</TableHead>
            {!narrow && <><TableHead className="w-[28%]">Input</TableHead><TableHead className="w-[28%]">Output</TableHead></>}
          </TableRow>
        </TableHeader>
        <TableBody>
          {tools.map(tool => (
            <Fragment key={tool.name}>
              <TableRow className="[&>td]:align-top [&>td]:whitespace-normal">
                <TableCell>
                  <Button variant="ghost" size="xs" className="-ml-1 h-auto max-w-full justify-start py-0.5 text-left font-mono whitespace-normal" aria-expanded={open.has(tool.name)} onClick={() => toggle(tool.name)}>
                    <ChevronRightIcon className={open.has(tool.name) ? "rotate-90" : undefined} /><span className="min-w-0 wrap-anywhere">{tool.name}</span>
                  </Button>
                </TableCell>
                <TableCell className="wrap-anywhere">{tool.description}</TableCell>
                {!narrow && <><TableCell><Fields schema={tool.inputJsonSchema} /></TableCell><TableCell><Fields schema={tool.outputJsonSchema} /></TableCell></>}
              </TableRow>
              {open.has(tool.name) && (
                <TableRow className="hover:bg-transparent">
                  <TableCell colSpan={narrow ? 2 : 4} className="p-3 whitespace-normal">
                    <div className="flex min-w-0 flex-col gap-3">
                      {narrow && <><Labelled title="Input"><Fields schema={tool.inputJsonSchema} /></Labelled><Labelled title="Output"><Fields schema={tool.outputJsonSchema} /></Labelled></>}
                      {/* `{}` says that the tool takes no answer. */}
                      {SCHEMAS.map(([title, key]) => tool[key] && Object.keys(tool[key]).length > 0 && <Json key={key} title={title} value={tool[key]} />)}
                    </div>
                  </TableCell>
                </TableRow>
              )}
            </Fragment>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function Fields({ schema }: { schema: JsonObject | undefined }) {
  if (!schema) return <span className="text-muted-foreground">Not declared</span>;
  const fields = schemaFields(schema);
  if (!fields.length) return <span className="text-muted-foreground">Nothing</span>;
  return (
    <ul className="flex flex-col gap-1.5 text-xs">
      {fields.map(({ path, type, required, description }) => (
        <li key={path} className="wrap-anywhere">
          {path && <code className="font-mono font-medium">{path}</code>} <code className="font-mono text-muted-foreground">{type}</code>
          {!required && <span className="text-muted-foreground"> optional</span>}
          {description && <p className="text-muted-foreground">{description}</p>}
        </li>
      ))}
    </ul>
  );
}
function Labelled({ title, children }: { title: string; children: React.ReactNode }) {
  return <div className="flex flex-col gap-1"><h4 className="text-xs font-medium text-muted-foreground">{title}</h4>{children}</div>;
}

function useTools(client: BeavoryClient, agent: AgentInfo): { tools: readonly ToolInfo[] | null; problem: string } {
  const [tools, setTools] = useState<readonly ToolInfo[] | null>(null), [problem, setProblem] = useState("");
  useEffect(() => {
    let current = true;
    setTools(null); setProblem("");
    client.getAgent(agent.id).listTools().then(list => { if (current) setTools(list); }, error => { if (current) setProblem(errorOf(error).message); });
    return () => { current = false; };
  }, [client, agent]);
  return { tools, problem };
}
