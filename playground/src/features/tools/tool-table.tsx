import { useEffect, useState } from "react";
import type { AgentInfo, BeavoryClient, JsonObject, ToolInfo } from "@beavory/client";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Code, ViewChoice, type DataView } from "@/features/chat/code";
import { usePlugins } from "@/hooks/use-plugins";
import { errorOf, type ChatStore } from "@/lib/chat-store";
import { json } from "@/lib/format";
import { schemaFields } from "@/lib/schema-fields";
import { cn } from "@/lib/utils";

/** What a tool declares, in the order of its use; a tool that has no `Progress` and the like shows none. */
const PARTS = [
  ["Input", "inputJsonSchema"], ["Output", "outputJsonSchema"], ["Progress", "progressJsonSchema"],
  ["Asks with", "payloadJsonSchema"], ["Answer", "responseJsonSchema"], ["Context", "contextJsonSchema"],
] as const;
const ALWAYS_SHOWN: readonly string[] = ["Input", "Output"];

interface Source { client: BeavoryClient; store: ChatStore; agent: AgentInfo }
/** A plugin's tool, of which the server tells no more. */
interface AddedTool { name: string; plugin: string }

/** The tools of every agent on the server. */
export function ToolsPage({ client, store, agents }: { client: BeavoryClient; store: ChatStore; agents: readonly AgentInfo[] }) {
  return (
    <div className="flex w-full flex-col gap-6 p-4 text-sm">
      <p className="text-muted-foreground">What each agent on this server can call. The server does not list the tools of plugins, so those come from the agent's newest run, by name only.</p>
      {agents.map(agent => (
        <section key={agent.id} className="flex min-w-0 flex-col gap-2">
          <h3 className="font-medium">{agent.id}</h3>
          <ToolTable client={client} store={store} agent={agent} />
        </section>
      ))}
    </div>
  );
}

/** Each tool in a row; its name opens the whole of it. */
export function ToolTable(source: Source) {
  return (
    <Tools {...source}>{(tools, open, added) => (
      <div className="bleed">
        <Table className="min-w-3xl table-fixed">
          <TableHeader>
            <TableRow><TableHead className="w-1/5">Tool</TableHead><TableHead>Description</TableHead><TableHead className="w-[28%]">Input</TableHead><TableHead className="w-[28%]">Output</TableHead></TableRow>
          </TableHeader>
          <TableBody>
            {tools.map(tool => (
              <TableRow key={tool.name} className="[&>td]:align-top [&>td]:whitespace-normal">
                <TableCell><Button variant="link" size="xs" className="h-auto max-w-full p-0 text-left font-mono whitespace-normal wrap-anywhere" onClick={() => open(tool)}>{tool.name}</Button></TableCell>
                <TableCell><p className="line-clamp-4 wrap-anywhere">{tool.description}</p></TableCell>
                <TableCell><Fields schema={tool.inputJsonSchema} /></TableCell>
                <TableCell><Fields schema={tool.outputJsonSchema} /></TableCell>
              </TableRow>
            ))}
            {added.map(({ name, plugin }) => (
              <TableRow key={name} className="[&>td]:align-top [&>td]:whitespace-normal">
                <TableCell className="font-mono text-xs wrap-anywhere">{name}</TableCell>
                <TableCell colSpan={3} className="text-muted-foreground">Added by the plugin <code className="font-mono">{plugin}</code></TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    )}</Tools>
  );
}

/** The tools of an agent that the next message leaves out. */
interface Choice { disabled: readonly string[]; onDisabled: (names: readonly string[]) => void }

/** Only the names, for a side column: a description can be long. A tool's drawer turns it off and on. */
export function ToolBadges({ disabled, onDisabled, ...source }: Source & Choice) {
  const badge = (name: string, look: "outline" | "secondary", open: () => void) => (
    <li key={name} className="min-w-0">
      <Badge variant={look} title={disabled.includes(name) ? "Off" : undefined} className={cn("max-w-full font-mono font-normal hover:bg-muted", disabled.includes(name) && "text-muted-foreground line-through")} render={<button type="button" onClick={open} />}><span className="truncate">{name}</span></Badge>
    </li>
  );
  return (
    <Tools {...source} choice={{ disabled, onDisabled }}>{(tools, open, added) => (
      <ul className="flex flex-wrap gap-1.5">
        {tools.map(tool => badge(tool.name, "outline", () => open(tool)))}
        {added.map(tool => badge(tool.name, "secondary", () => open(tool)))}
      </ul>
    )}</Tools>
  );
}

function Tools({ client, store, agent, choice, children }: Source & { choice?: Choice; children: (tools: readonly ToolInfo[], open: (tool: ToolInfo | AddedTool) => void, added: readonly AddedTool[]) => React.ReactNode }) {
  const { tools, problem } = useTools(client, agent), found = usePlugins(client, store, agent).value?.plugins ?? [];
  const added = found.flatMap(plugin => plugin.tools.map(name => ({ name, plugin: plugin.id })));
  // The tool stays while its drawer slides out.
  const [shown, setShown] = useState<ToolInfo | AddedTool | null>(null), [open, setOpen] = useState(false);
  if (problem) return <p role="alert" className="text-destructive">{problem}</p>;
  if (!tools) return null;
  if (!tools.length && !added.length) return <p className="text-muted-foreground">This agent has no tools of its own.</p>;
  return (
    <>
      {children(tools, tool => { setShown(tool); setOpen(true); }, added)}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent className="gap-0 data-[side=right]:w-[92%] data-[side=right]:sm:max-w-xl">
          {shown && <ToolDetails key={shown.name} tool={shown} choice={choice} />}
        </SheetContent>
      </Sheet>
    </>
  );
}

function ToolDetails({ tool, choice }: { tool: ToolInfo | AddedTool; choice?: Choice }) {
  const [view, setView] = useState<DataView>("Pretty"), declared = "plugin" in tool ? null : tool;
  return (
    <>
      <SheetHeader className="gap-1.5 px-5 pt-5 pr-14 pb-4">
        <SheetTitle className="font-mono text-base font-semibold wrap-anywhere">{tool.name}</SheetTitle>
        <SheetDescription className="whitespace-pre-wrap wrap-anywhere">{"plugin" in tool ? <>Added by the plugin <code className="font-mono">{tool.plugin}</code></> : tool.description}</SheetDescription>
      </SheetHeader>
      <div className="flex min-h-10 shrink-0 items-center border-b px-5 pb-3">
        {declared && <ViewChoice of={tool.name} view={view} onView={setView} />}
        {choice && (
          <label className="ml-auto flex items-center gap-2">
            Enabled
            <Switch checked={!choice.disabled.includes(tool.name)} onCheckedChange={on => choice.onDisabled(on ? choice.disabled.filter(name => name !== tool.name) : [...choice.disabled, tool.name])} />
          </label>
        )}
      </div>
      {declared && <div className="min-h-0 flex-1 overflow-y-auto">
        {view === "JSON"
          ? <div className="p-5"><Code tall title="JSON" language="json" value={json(declared)} /></div>
          : PARTS.map(([title, key]) => {
            // `{}` says that the tool takes no answer.
            const schema = declared[key], given = schema && Object.keys(schema).length > 0;
            return (given || ALWAYS_SHOWN.includes(title)) && <SchemaTable key={key} title={title} schema={given ? schema : undefined} />;
          })}
      </div>}
    </>
  );
}

/** The fields of a schema, each in a row from edge to edge. */
function SchemaTable({ title, schema }: { title: string; schema: JsonObject | undefined }) {
  const fields = schema && schemaFields(schema);
  return (
    <section aria-label={title} className="border-b last:border-b-0">
      <h4 className="px-5 pt-5 pb-2 text-sm font-semibold">{title}</h4>
      {!fields?.length ? <p className="px-5 pb-5 text-muted-foreground">{fields ? "Nothing" : "Not declared"}</p> : (
        <dl className="divide-y border-t">
          {fields.map(({ path, type, required, description }) => (
            <div key={path} className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-4 px-5 py-3">
              <dt className="flex min-w-0 flex-col items-start gap-1">
                <code className="font-mono text-[13px] font-medium wrap-anywhere">{path || "value"}</code>
                {!required && <span className="text-xs text-muted-foreground">optional</span>}
              </dt>
              <dd className="flex min-w-0 flex-col gap-1">
                <code className="font-mono text-xs leading-5 text-muted-foreground wrap-anywhere">{type}</code>
                {description && <p className="wrap-anywhere">{description}</p>}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </section>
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
