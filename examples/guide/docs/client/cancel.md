---
title: Cancel runs
description: "Stop a run from the browser."
---

# Cancel runs

Closing a page does not stop the work on the server. A Stop button has to say so.

## Stop a run

Every method takes a `signal`. On `agent.generate()` and `agent.stream()` it means what it means in core: aborting it cancels what the call runs.

```ts
const controller = new AbortController();
const timer = setTimeout(() => controller.abort("Took too long"), 30_000);
try {
  const result = await client.getAgent("assistant").generate("Summarize this report.", { signal: controller.signal });
  if (result.status === "cancelled") console.log("cancelled:", result.reason); // "Took too long"
} finally {
  clearTimeout(timer);
}
```

- **The client aborts the call on the server**, with the reason when it is a string. This works even before the server answers.
- **Then the call ends like a cancelled run in core.** The request stays open: `generate()` resolves with the outcome, status `cancelled` and your reason (or `completed` if the run finished first), and a stream yields the cancelled state and ends. A `stream()` aborted before its response still opens and ends that way.
- **A question is never cancelled.** Once the run stores a question for a person, the `signal` does nothing, as in core: the call answers `suspended`. A `resume` or `recover` aborted before it starts rejects with the signal's reason, and the question or the unfinished run stays as it was. To cancel a question, call `agent.abort(streamId)`.
- **When the abort does not reach the call, the request closes instead** and the call rejects with the signal's reason: the server refuses the abort, for example with 403, or does not find the call for 30 seconds, because its request never arrived or another server process runs it. A run that had started then goes on; stop it with `agent.abort(streamId)`.

Leaving a `for await` loop without aborting only closes the stream, and the run goes on.

A Session call's `signal` works as in core, on `followUp()`, `resume()` and `recover()`. Aborting it, during the call or after it returned, cancels only that call's execution: a queued input is dropped, a running one is cancelled, and the inputs queued behind it still run. The client aborts it through the Session's abort route with the receipt's `streamId`. Aborted before the receipt arrives, the request stays open and the abort follows the receipt: the call resolves with the receipt at once, as in core, and the cancellation is stored in the background. Without a receipt after 30 seconds, the request closes and the call rejects with the signal's reason. Pass one signal per call, as with `fetch`: the client cannot see when a Session's execution ends, so a signal reused across calls keeps one listener per call until it aborts, and then sends one abort per call.

```ts
const stop = new AbortController();
const receipt = await session.followUp("Draft the reply.", { signal: stop.signal });
stop.abort("Changed my mind"); // cancels receipt.streamId only
```

On every other method, such as `session.state.stream()`, aborting `signal` only cancels the HTTP request, and the method throws the abort reason. To stop all of a Session's work and drop its queue, call `session.abort()`; `abort()` on a Session state stream does the same.
