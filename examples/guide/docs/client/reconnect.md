---
title: Reconnect
description: "Pick up a conversation after the connection drops."
---

# Reconnect

Phones change networks and laptops sleep. The run goes on without the browser, so you only need to look at it again.

## Reconnect a stream

Connections drop: a laptop sleeps, a phone changes networks, a proxy closes a stream that was silent too long, a server restarts. The client does not reconnect for you, and how you recover depends on the stream.

**A Session's state stream** is the one built for reconnecting. Each new stream starts with the current state, and every snapshot is complete, so opening it again is all you need:

```ts
import { BeavoryClientError, type SessionClient, type State } from "@beavory/client";

const RECONNECT_DELAY_MS = 1000;
const SERVER_ERROR = 500;

async function watch(session: SessionClient, render: (state: State) => void, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    try {
      for await (const event of await session.state.stream({ signal })) render(event.payload.state);
    } catch (error) {
      if (signal.aborted) return;
      // 401, 403 or 404 will fail again: let the caller handle them.
      if (BeavoryClientError.isInstance(error) && error.status !== undefined && error.status < SERVER_ERROR) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, RECONNECT_DELAY_MS));
  }
}
```

- **Nothing is replayed, and nothing needs to be.** The first snapshot after reconnecting shows the whole conversation, including a turn that finished while you were away.
- **Reconnecting never sends input again.** Input you queued before the drop is already on the server. If a `followUp()` itself failed with a network error, read `session.state.get()` or the history before you send it again: the server may have received it.
- **The stream also ends normally** when the server shuts down or a client disposes the Session. The loop above reconnects in that case too; the next request reopens the Session from storage.
- **Wait between attempts**, and back off longer after repeated failures, so a server that is down is not flooded with requests.

**A direct run's stream**, from `agent.stream()`, cannot be reattached; the server has no route to watch a run that a Session does not own. The run itself goes on after the drop. If the conversation matters, run it in a Session. If you only need to stop it, call `agent.abort(streamId)`.

**A graph stream** cannot be reattached either, but the run is stored: read it with `getGraph(id).runs.get(runId).info()`, using the stream's `runId`.
