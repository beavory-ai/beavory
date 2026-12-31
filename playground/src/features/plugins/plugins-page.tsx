import { useState } from "react";
import type { AgentInfo, BeavoryClient } from "@beavory/client";
import { PlugIcon } from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import { KindBadge, KindIcon } from "@/components/marks";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { usePlugins } from "@/hooks/use-plugins";
import type { ChatStore } from "@/lib/chat-store";
import { time } from "@/lib/format";
import type { PluginView } from "@/lib/plugins";

interface Source { client: BeavoryClient; store: ChatStore; agent: AgentInfo }

/** What the plugins add to every agent on the server. */
export function PluginsPage({ client, store, agents }: Omit<Source, "agent"> & { agents: readonly AgentInfo[] }) {
  return (
    <div className="flex w-full flex-col gap-6 p-4 text-sm">
      <p className="text-muted-foreground">What each plugin adds to an agent, as it was in the agent's newest run. Add or remove plugins in your code, then restart the server.</p>
      {agents.length === 0 && <EmptyState icon={PlugIcon} title="This server has no agents" />}
      {agents.map(agent => (
        <section key={agent.id} aria-label={agent.id} className="flex min-w-0 flex-col gap-2">
          <h3 className="flex items-center gap-2 font-medium"><KindIcon kind="agent" />{agent.id}</h3>
          <Plugins client={client} store={store} agent={agent}>{(plugins, open, at) => (
            <>
              <div className="bleed">
                <Table className="min-w-2xl table-fixed">
                  <TableHeader><TableRow><TableHead className="w-1/4">Plugin</TableHead><TableHead className="w-20">Version</TableHead><TableHead>Tools</TableHead><TableHead>Hooks</TableHead></TableRow></TableHeader>
                  <TableBody>
                    {plugins.map(plugin => (
                      <TableRow key={plugin.id} className="[&>td]:align-top [&>td]:whitespace-normal">
                        <TableCell><span className="flex gap-2"><KindIcon kind="plugin" /><Button variant="link" size="xs" className="h-auto max-w-full p-0 text-left font-mono whitespace-normal wrap-anywhere" onClick={() => open(plugin)}>{plugin.id}</Button></span></TableCell>
                        <TableCell className="tabular-nums">{plugin.version}</TableCell>
                        <TableCell><Names names={plugin.tools} /></TableCell>
                        <TableCell><Names names={plugin.hooks.map(({ event }) => event)} /></TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
              <p className="text-xs text-muted-foreground">Seen in the run of {time(at)}.</p>
            </>
          )}</Plugins>
        </section>
      ))}
    </div>
  );
}

/** Only the names, for a side column. */
export function PluginBadges(source: Source) {
  return (
    <Plugins {...source}>{(plugins, open) => (
      <ul className="flex flex-wrap gap-1.5">
        {plugins.map(plugin => (
          <li key={plugin.id} className="min-w-0"><KindBadge kind="plugin" name={plugin.id} onClick={() => open(plugin)} /></li>
        ))}
      </ul>
    )}</Plugins>
  );
}

function Plugins({ client, store, agent, children }: Source & { children: (plugins: readonly PluginView[], open: (plugin: PluginView) => void, at: string) => React.ReactNode }) {
  const { value, problem } = usePlugins(client, store, agent);
  // The plugin stays while its drawer slides out.
  const [shown, setShown] = useState<PluginView | null>(null), [open, setOpen] = useState(false);
  if (agent.links.sessions === undefined) return <p className="text-muted-foreground">Not known: an agent without a Controller stores no runs.</p>;
  if (!value) return problem ? <p role="alert" className="text-destructive">{problem}</p> : null;
  if (value.at === null) return <p className="text-muted-foreground">Run this agent once to see its plugins.</p>;
  if (!value.plugins) return <p className="text-muted-foreground">Not known: its newest run stored no steps.</p>;
  if (!value.plugins.length) return <p className="text-muted-foreground">No plugins.</p>;
  return (
    <>
      {children(value.plugins, plugin => { setShown(plugin); setOpen(true); }, value.at)}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent className="data-[side=right]:w-[92%] data-[side=right]:sm:max-w-xl">
          {shown && <>
            <SheetHeader className="border-b pr-12">
              <SheetTitle className="flex items-center gap-2 font-mono text-sm wrap-anywhere"><KindIcon kind="plugin" />{shown.id}</SheetTitle>
              <SheetDescription>Version {shown.version}, on {agent.id}</SheetDescription>
            </SheetHeader>
            <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-4 pb-4">
              <Part title="Tools it adds"><Names names={shown.tools} /></Part>
              <Part title="Hooks that can change or stop the run"><Names names={shown.hooks.filter(({ acts }) => acts).map(({ event }) => event)} /></Part>
              <Part title="Hooks that only watch"><Names names={shown.hooks.filter(({ acts }) => !acts).map(({ event }) => event)} /></Part>
              <Part title="Questions it can ask a person"><Names names={shown.asks} /></Part>
              {shown.others.length > 0 && <Part title="Also registers"><Names names={shown.others.map(({ kind, id }) => `${kind}: ${id}`)} /></Part>}
            </div>
          </>}
        </SheetContent>
      </Sheet>
    </>
  );
}

function Part({ title, children }: { title: string; children: React.ReactNode }) {
  return <section className="flex flex-col gap-1"><h4 className="text-xs font-medium text-muted-foreground">{title}</h4>{children}</section>;
}
function Names({ names }: { names: readonly string[] }) {
  if (!names.length) return <span className="text-muted-foreground">None</span>;
  return <ul className="flex flex-col gap-1 font-mono text-xs">{names.map(name => <li key={name} className="wrap-anywhere">{name}</li>)}</ul>;
}
