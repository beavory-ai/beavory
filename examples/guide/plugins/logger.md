---
title: Logger
description: Log Agent and Session events as JSON to the console, to JSON Lines files or to your own destination with @beavory/logger, and choose what each level includes.
---

# Logger

`@beavory/logger` writes one JSON object for each lifecycle event of a run: executions starting and ending, turns, model calls, tool calls, Session and Thread changes, and errors. Add it as a plugin and every execution of the Controller is logged, with no change to your Agent.

It is an ordinary plugin built on notification hooks, so it sees exactly the events described in [Events and hooks](../reference/events-and-hooks.md). Where the entries go is up to a transport: the console by default, JSON Lines files with `FileTransport`, or anything you write.

## Quickstart

Install the package:

```sh
npm install @beavory/logger
```

Save this as `logger.ts`:

```ts
import { Agent, Controller } from "@beavory/core";
import { MockModel } from "@beavory/core/testing";
import { LoggerPlugin } from "@beavory/logger";

const agent = new Agent({ id: "assistant", model: new MockModel([{ text: "Hello!" }]) });
const controller = new Controller({ id: "my-app", agent, plugins: [new LoggerPlugin()] });

try {
  await controller.initialize();
  await agent.generate("Say hello.");
} finally {
  await controller.dispose(); // waits for pending log writes
}
```

Run `node logger.ts`. Nine lines appear on stderr, one per event: `ready`, `thread.started`, `stream.started`, `turn.start`, `text.start`, `text.end`, `model.end`, `turn.end` and `stream.end`. Two of them, shortened:

```text
{"type":"ready","payload":{"agentId":"assistant"},"controllerId":"my-app","agentId":"assistant","timestamp":"2026-12-18T08:54:29.343Z","level":"info"}
{"type":"text.end","payload":{"messageId":"13c2…","partId":"part-0","partIndex":0,"status":"completed","text":"Hello!",…},"controllerId":"my-app","agentId":"assistant","scope":{},"threadId":"3068…","streamId":"f0ec…","handleId":"8d4b…","sequence":15,"timestamp":"2026-12-18T08:54:29.375Z","level":"info"}
```

An entry is the event itself plus a `level`: its `type`, its `payload`, a `timestamp`, and the identity fields of the event, such as `controllerId`, `agentId`, `threadId`, `streamId`, `sessionId` and `sequence`. The IDs let you filter one conversation or one execution out of a shared log. `sequence` never goes down within one handle (`handleId`), but it is not a count or a unique ID: it can skip numbers, because hook-only events use them too, and it can repeat, because `state.changed` shares the number of the event that caused it. The first event you receive need not be 1, and a resume or recover runs on a new handle whose numbers start again. To order events, use `handleId` and `sequence` together with arrival order. Events of a Session itself, such as `session.*`, have no `handleId` and a separate counter per Session.

Await `controller.dispose()` before your process exits. It waits for writes still in progress and closes the transports; a process that exits first can lose the last entries.

Replace `MockModel` with your real model; the logger does not depend on it.

## When to use the logger

| You need | Use |
| --- | --- |
| Readable JSON for local development and debugging | The logger with the default console transport |
| Plain JSON logs shipped to a log service | The logger with `FileTransport` or your own transport |
| Traces with spans, timing and parent-child calls in an observability backend | [OpenTelemetry](../integrations/opentelemetry.md) |
| One metric or alert, such as a count of denied tools | Your own plugin with a `tool.end` hook; see [Plugins and hooks](plugins-and-hooks.md) |
| The full stored history of a conversation | The Thread's history, not logs; see [Sessions and threads](../docs/sessions-and-threads.md) |

You can use the logger and OpenTelemetry together. They hook the same events independently.

## Set the level

```ts
const logger = new LoggerPlugin({ level: "debug" });
```

Each event has a level, and only entries at or above the configured level reach the transports. Levels rank `debug < info < warn < error`, and the default is `info`. An unknown level throws when you construct the plugin.

| Level | Events |
| --- | --- |
| `error` | Any event whose payload carries an `error`: `diagnostic`, `model.error`, `stream.error`, a `tool.end` for a failed call, a `stream.end` for a failed execution |
| `warn` | `stream.suspended`: the run is waiting for a person |
| `info` | Lifecycle events: `ready`, `stream.started`, `stream.end`, `stream.resumed`, `stream.cancel`, `turn.start`, `turn.end`, `model.end` (with the model's response), `tool.call.*`, `tool.start`, `tool.end`, `text.start`, `text.end`, `reasoning.start`, `reasoning.end`, `thread.started`, `thread.forked`, `thread.renamed`, `thread.deleted`, and the `session.*` events |
| `debug` | Everything at `info`, plus `input.received` (the user's messages), `model.start` (the full model request, with instructions and history), `text.delta`, `reasoning.delta`, `tool.progress` (tool progress) and `model.usage` |

`debug` is a lot of output: one entry per streamed text chunk, and the whole conversation again in every `model.start`. Use it while you investigate a problem, not in production.

The level is not only about volume. `info` entries already contain model responses and tool results; `debug` adds the user's messages and your instructions. Check what each level sends before you ship logs to a third party.

## Write to files

Entries go to the console unless you set `transports`. `FileTransport` appends JSON Lines to a file, and `groupBy` splits them by Session, Thread or execution:

```ts
import { ConsoleTransport, FileTransport, LoggerPlugin, logGroup } from "@beavory/logger";

const logger = new LoggerPlugin({
  transports: [
    new ConsoleTransport(),
    new FileTransport({ path: "./logs/app.jsonl", groupBy: logGroup.session }),
  ],
});
```

With `path: "./logs/app.jsonl"`, the entries land here:

| `groupBy` | File |
| --- | --- |
| Omitted or `logGroup.none` | `logs/app.jsonl` |
| `logGroup.thread` | `logs/threads/<threadId>.jsonl` |
| `logGroup.session` | `logs/sessions/<sessionId>/<threadId>.jsonl` |
| `logGroup.stream` | `logs/streams/<streamId>.jsonl` |

- An entry without the IDs its group needs goes to `path` itself. `ready` has no Thread, and an `agent.generate()` call outside a Session has no `sessionId`, so with `logGroup.session` those entries stay in `logs/app.jsonl`.
- IDs are encoded into portable file names, so an ID with unsafe characters cannot escape the directory. Upper-case letters and some punctuation are escaped too, because some file systems ignore case. The original IDs stay in the JSON.
- Parent directories are created for you. The file extension of `path` is reused for grouped files; `.log` works as well as `.jsonl`.
- Entries are appended in order. Writes waiting for the same file are combined into one append. If a previous process died in the middle of a line, the transport cuts the partial line before appending, so every line stays valid JSON.
- Transports in one process coordinate writes to the same file, but nothing coordinates two processes. Give each process or worker thread its own file.
- `transports: []` turns output off.

## Send logs somewhere else

A transport is any object with `write(entry)` and an optional `close()`. `write` may return a promise:

```ts
import { LoggerPlugin, type LogEntry, type LogTransport } from "@beavory/logger";

const BATCH_SIZE = 100;

class HttpTransport implements LogTransport {
  readonly #url: string;
  #batch: LogEntry[] = [];

  constructor(url: string) {
    this.#url = url;
  }

  write(entry: LogEntry): void | Promise<void> {
    this.#batch.push(entry);
    if (this.#batch.length >= BATCH_SIZE) return this.#flush();
  }

  close(): Promise<void> {
    return this.#flush();
  }

  async #flush(): Promise<void> {
    const entries = this.#batch;
    this.#batch = [];
    if (!entries.length) return;
    const response = await fetch(this.#url, {
      method: "POST",
      headers: { "content-type": "application/x-ndjson" },
      body: entries.map(entry => JSON.stringify(entry)).join("\n"),
    });
    if (!response.ok) throw new Error(`Log upload failed with HTTP ${response.status}`);
  }
}

const logger = new LoggerPlugin({
  level: "warn",
  transports: [new HttpTransport("https://logs.example.com/ingest")],
});
```

Why the batch: the logger hooks are notifications, and Beavory awaits notification handlers during a run. The logger returns the transport's promise, so a run waits for every write. A transport that makes one 100 ms request per entry adds about a second to a run that emits ten events. Buffer in memory and flush in the background or in batches, as above, and flush the rest in `close()`.

- The logger owns its transports. It calls `close()` on each when the plugin is disposed, after waiting for pending writes. Do not share one transport instance between two loggers.
- A transport that throws or rejects is reported as a `diagnostic` event; the logger then logs that diagnostic at `error` to every transport, including the one that failed. Other transports still get every entry, and the run continues.
- Entries are frozen event objects. Copy them before you add fields, and remove what your destination must not store.

### Read an entry's payload

`LogEntry` is a union with one member per logged event. Check `entry.type` and TypeScript narrows `entry.payload` to that event's payload, as listed in [Events and hooks](../reference/events-and-hooks.md):

```ts
import { model, stream } from "@beavory/core";
import { LOGGED_EVENTS, type LogEntry, type LogTransport } from "@beavory/logger";

class FailureTransport implements LogTransport {
  write(entry: LogEntry): void {
    if (entry.type === model.error)
      console.error(entry.threadId, entry.payload.error.code, entry.payload.error.message);
    else if (entry.type === stream.end && entry.payload.status !== "completed")
      console.error(entry.streamId, entry.payload.status, entry.payload.reason);
  }
}

console.log(LOGGED_EVENTS.includes(model.usage)); // true
```

`LOGGED_EVENTS` is the list of event names the logger writes, and the logger subscribes to exactly that list. The list is fixed; the level decides which of them reach the transports.

## Load it from a plugin directory

The package's default export is a logger with default options, so a host using `PluginManager` can install it by name:

```ts
await manager.install("@beavory/logger");
```

That default instance logs at `info` to the console. A host cannot pass it options; construct `new LoggerPlugin({ ... })` in code when you need a level or transports. See [Package and load plugins](authoring.md).

## Related

| Goal | Start here |
| --- | --- |
| Trace runs in an observability backend | [OpenTelemetry](../integrations/opentelemetry.md) |
| Write your own hook-based plugin | [Plugins and hooks](plugins-and-hooks.md) |
| See what each event carries | [Events and hooks](../reference/events-and-hooks.md) |

The [`@beavory/logger` README](../../../plugins/logger/README.md) has the full API: options, levels per event, file grouping and the `LogTransport` contract.
