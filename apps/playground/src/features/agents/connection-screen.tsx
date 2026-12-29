import { useState, type FormEvent, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import type { Connection, ConnectionState } from "@/lib/connection";
import logo from "@/logo.svg";

/** Loading the page again forgets the token and everything the last user saw. */
export function signOut(): void {
  try { sessionStorage.clear(); } catch { /* A browser that blocks site data kept nothing. */ }
  location.assign("/");
}

/** What the page shows while there is no server to talk to, or the server wants to know who asks. */
export function ConnectionScreen({ connection, state }: { connection: Connection; state: Exclude<ConnectionState, { status: "ready" }> }) {
  switch (state.status) {
    case "connecting": return <Frame title="Connecting to your server"><Spinner aria-label="Connecting" /></Frame>;
    case "offline": return (
      <Frame title={state.message}>
        <p>Start your Beavory server, for example with <code>npm start</code>. This page connects by itself.</p>
        <p>If it uses another address, run <code>beavory dev --url &lt;address&gt;</code>.</p>
      </Frame>
    );
    case "forbidden": return (
      <Frame title="You may not use this server">
        <p>Your sign-in works, but the server does not allow this user. Its developer decides who may.</p>
        <Button variant="outline" onClick={signOut}>Sign in as someone else</Button>
      </Frame>
    );
    case "unauthorized": return <SignIn connection={connection} rejected={state.rejected} again={state.agents.length > 0} />;
  }
}

/** `again`: the server stopped accepting the token while the page was in use. */
function SignIn({ connection, rejected, again }: { connection: Connection; rejected: boolean; again: boolean }) {
  const [token, setToken] = useState(""), [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    await connection.signIn(token);
    setBusy(false);
  };
  return (
    <Frame title="Sign in">
      <form onSubmit={submit} className="flex flex-col gap-3">
        <Label htmlFor="token">API key or token</Label>
        <Input id="token" type="password" autoComplete="off" autoFocus required value={token} onChange={event => setToken(event.target.value)}
          aria-invalid={rejected || undefined} aria-describedby="token-help" />
        {rejected && <p role="alert" className="text-destructive">The server did not accept this key or token.</p>}
        <p id="token-help">The one your server's sign-in accepts. This tab forgets it when you close it.</p>
        <Button type="submit" disabled={busy}>{busy ? "Signing in" : "Sign in"}</Button>
        {again && <Button type="button" variant="outline" onClick={signOut}>Sign in as someone else</Button>}
      </form>
    </Frame>
  );
}

function Frame({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="grid h-full place-items-center p-6">
      <div className="flex w-full max-w-sm flex-col gap-4 text-sm text-muted-foreground [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:text-foreground">
        <img src={logo} alt="" className="size-10" />
        <h1 className="text-xl font-semibold wrap-anywhere text-foreground">{title}</h1>
        {children}
      </div>
    </main>
  );
}
