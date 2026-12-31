import { useCallback, useState } from "react";
import type { AgentInfo, BeavoryClient, PluginInfo } from "@beavory/client";
import { PlugIcon } from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import { KindBadge, KindIcon } from "@/components/marks";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Confirm, Problem, useAction } from "@/features/evals/parts";
import { usePolled } from "@/hooks/use-polled";
import { pluginsOf } from "@/lib/agent-tools";

interface Source { client: BeavoryClient; agent: AgentInfo; /** After a plugin was turned on or off. */ onChanged?: () => void }

/** What the plugins add to every agent on the server. */
export function PluginsPage({ client, agents }: { client: BeavoryClient; agents: readonly AgentInfo[] }) {
  return (
    <div className="flex w-full flex-col gap-6 p-4 text-sm">
      {agents.length === 0 && <EmptyState icon={PlugIcon} title="This server has no agents" />}
      {agents.map(agent => (
        <section key={agent.id} aria-label={agent.id} className="flex min-w-0 flex-col gap-2">
          <h3 className="flex items-center gap-2 font-medium"><KindIcon kind="agent" />{agent.id}</h3>
          <Plugins client={client} agent={agent}>{(plugins, open) => (
            <div className="bleed">
              <Table className="min-w-2xl table-fixed">
                <TableHeader><TableRow><TableHead className="w-1/4">Plugin</TableHead><TableHead className="w-20">Version</TableHead><TableHead>Tools</TableHead><TableHead>Hooks</TableHead></TableRow></TableHeader>
                <TableBody>
                  {plugins.map(plugin => (
                    <TableRow key={plugin.id} className="[&>td]:align-top [&>td]:whitespace-normal">
                      <TableCell>{plugin.attached
                        ? <span className="flex gap-2"><KindIcon kind="plugin" /><Button variant="link" size="xs" className="h-auto max-w-full p-0 text-left font-mono whitespace-normal wrap-anywhere" onClick={() => open(plugin.id)}>{plugin.id}</Button></span>
                        : <KindBadge kind="plugin" off name={plugin.id} onClick={() => open(plugin.id)} />}</TableCell>
                      <TableCell className="tabular-nums">{plugin.version}</TableCell>
                      <TableCell><Names names={plugin.tools.map(({ name }) => name)} /></TableCell>
                      <TableCell><Names names={plugin.hooks.map(({ event }) => event)} /></TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}</Plugins>
        </section>
      ))}
    </div>
  );
}

/** Only the names, for a side column. A plugin's drawer turns it off and on. */
export function PluginBadges(source: Source) {
  return (
    <Plugins {...source}>{(plugins, open) => (
      <ul className="flex flex-wrap gap-1.5">
        {plugins.map(({ id, attached }) => (
          <li key={id} className="min-w-0"><KindBadge kind="plugin" name={id} off={!attached} onClick={() => open(id)} /></li>
        ))}
      </ul>
    )}</Plugins>
  );
}

function Plugins({ client, agent, onChanged, children }: Source & { children: (plugins: readonly PluginInfo[], open: (id: string) => void) => React.ReactNode }) {
  const { value: plugins, problem, refresh } = usePolled(useCallback(() => pluginsOf(client, agent), [client, agent]));
  // The plugin stays while its drawer slides out.
  const [id, setId] = useState<string | null>(null), [open, setOpen] = useState(false), shown = plugins?.find(plugin => plugin.id === id);
  if (agent.links.sessions === undefined) return <p className="text-muted-foreground">None: only an agent with a Controller has plugins.</p>;
  if (!plugins) return problem ? <p role="alert" className="text-destructive">{problem}</p> : null;
  if (!plugins.length) return <p className="text-muted-foreground">No plugins.</p>;
  return (
    <>
      {children(plugins, id => { setId(id); setOpen(true); })}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent className="gap-0 data-[side=right]:w-[92%] data-[side=right]:sm:max-w-xl">
          {shown && <PluginDetails key={shown.id} plugin={shown} agentId={agent.id} onSwitch={async on => {
            const all = client.getAgent(agent.id).plugins;
            await (on ? all.attach(shown.id) : all.detach(shown.id));
            await refresh();
            onChanged?.();
          }} />}
        </SheetContent>
      </Sheet>
    </>
  );
}

function PluginDetails({ plugin, agentId, onSwitch }: { plugin: PluginInfo; agentId: string; onSwitch: (on: boolean) => Promise<void> }) {
  const { busy, problem, act } = useAction(), [leaving, setLeaving] = useState(false);
  const acts = plugin.hooks.filter(({ kind }) => kind !== "notification"), watches = plugin.hooks.filter(({ kind }) => kind === "notification");
  const named = (wanted: string) => plugin.capabilities.filter(({ kind }) => kind === wanted).map(({ id }) => id);
  const others = plugin.capabilities.filter(({ kind }) => kind !== "tool" && kind !== "interruption");
  return (
    <>
      <SheetHeader className="gap-1.5 px-5 pt-5 pr-14 pb-4">
        <SheetTitle className="flex items-center gap-2 font-mono text-base font-semibold wrap-anywhere"><KindIcon kind="plugin" />{plugin.id}</SheetTitle>
        <SheetDescription>Version {plugin.version}, on {agentId}</SheetDescription>
      </SheetHeader>
      <div className="flex min-h-10 shrink-0 items-center gap-3 border-b px-5 pb-3">
        <Problem>{problem}</Problem>
        <label className="ml-auto flex items-center gap-2">
          Enabled
          <Switch checked={plugin.attached} disabled={busy} onCheckedChange={on => { if (on) void act(() => onSwitch(true)); else setLeaving(true); }} />
        </label>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-5">
        <Part title="Tools it adds"><Names names={named("tool")} /></Part>
        <Part title="Hooks that can change or stop the run"><Names names={acts.map(({ event }) => event)} /></Part>
        <Part title="Hooks that only watch"><Names names={watches.map(({ event }) => event)} /></Part>
        <Part title="Questions it can ask a person"><Names names={named("interruption")} /></Part>
        {others.length > 0 && <Part title="Also registers"><Names names={others.map(({ kind, id }) => `${kind}: ${id.startsWith(plugin.id + ":") ? id.slice(plugin.id.length + 1) : id}`)} /></Part>}
      </div>
      {leaving && <Confirm title={`Turn off ${plugin.id} for everyone?`} action="Turn off" onConfirm={() => onSwitch(false)} onClose={() => setLeaving(false)}
        text={`Every new run of ${agentId} goes without it, whoever starts it, until it is turned on again or the server restarts.${acts.length ? " What it checks or blocks is no longer checked or blocked." : ""} A run that waits for an answer may not go on before then.`} />}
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
