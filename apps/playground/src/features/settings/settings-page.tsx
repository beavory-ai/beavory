import { useState } from "react";
import { ExternalLinkIcon } from "lucide-react";
import { Choice } from "@/components/choice";
import { Button } from "@/components/ui/button";
import { signOut } from "@/features/agents/connection-screen";
import { useStore } from "@/hooks/use-store";
import type { Connection } from "@/lib/connection";
import { chooseTheme, savedTheme, THEMES, type Theme } from "@/lib/theme";

/** Set by Vite. */
declare const CLI_VERSION: string;
const REPOSITORY = "https://github.com/beavory-ai/beavory";

export function SettingsPage({ connection }: { connection: Connection }) {
  const [theme, setTheme] = useState(savedTheme), { status } = useStore(connection);
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-3xl flex-col divide-y px-4 text-sm">
        <Group title="Appearance">
          <Row title="Theme" help="How the playground looks in this browser."><Choice label="Theme" className="w-36" value={theme} options={THEMES} onChange={value => { chooseTheme(value as Theme); setTheme(value as Theme); }} /></Row>
        </Group>
        <Group title="Connection">
          <Row title="Server" help="The Beavory server this playground shows.">{status === "ready" ? "Connected" : "Not reachable, trying again"}</Row>
          <Row title="Playground address" help="Where this page is served."><code className="font-mono text-xs">{location.origin}</code></Row>
          <Row title="Sign-in" help={connection.signedIn ? "This tab keeps your key or token until you close or reload it." : "The server lets everyone who opens this page use it."}>
            {connection.signedIn ? <Button variant="outline" size="sm" onClick={signOut}>Sign out</Button> : "Not required"}
          </Row>
        </Group>
        <Group title="About">
          <Row title="Version" help="The version of @beavory/cli."><span className="tabular-nums">{CLI_VERSION}</span></Row>
          <Row title="Source code" help="Report a problem or read the code."><Button variant="outline" size="sm" render={<a href={REPOSITORY} target="_blank" rel="noreferrer" />} nativeButton={false}>GitHub<ExternalLinkIcon /></Button></Row>
        </Group>
      </div>
    </div>
  );
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return <section aria-label={title} className="grid gap-x-8 gap-y-2 py-6 md:grid-cols-[9rem_1fr]"><h3 className="pt-3 font-medium">{title}</h3><div className="divide-y">{children}</div></section>;
}
function Row({ title, help, children }: { title: string; help: string; children: React.ReactNode }) {
  return (
    <div className="flex min-h-16 flex-wrap items-center justify-between gap-x-6 gap-y-2 py-3">
      <div className="min-w-0"><p>{title}</p><p className="text-muted-foreground">{help}</p></div>
      <div className="min-w-0 text-muted-foreground wrap-anywhere">{children}</div>
    </div>
  );
}
