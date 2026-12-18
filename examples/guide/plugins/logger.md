---
title: Logger
description: Log Agent and Session events as JSON to the console, to JSON Lines files or to your own destination with @tessar/logger.
---

# Logger

`@tessar/logger` writes one JSON object for each lifecycle event of a run: streams starting and ending, turns, model calls, tool calls, Session changes and errors. Add it as a plugin and every execution of the Controller is logged, with no change to your Agent.

## Quickstart

Install the package:

```sh
npm install @tessar/logger
```

Save this as `logger.ts`:

```ts
import { Agent, Controller } from "@tessar/core";
import { ScriptedProvider } from "@tessar/core/testing";
import { LoggerPlugin } from "@tessar/logger";

const agent = new Agent({ id: "assistant", model: new ScriptedProvider([{ text: "Hello!" }]) });
const controller = new Controller({ id: "my-app", agent, plugins: [new LoggerPlugin()] });

try {
  await controller.initialize();
  await agent.generate("Say hello.");
} finally {
  await controller.dispose(); // waits for pending log writes
}
```

Run `node logger.ts`. Each event is one line on stderr:

```text
{"type":"ready","payload":{"agentId":"assistant"},"controllerId":"my-app","agentId":"assistant","timestamp":"...","level":"info"}
{"type":"stream.started","payload":{...},"controllerId":"my-app","agentId":"assistant","threadId":"...","streamId":"...","level":"info"}
```

What to know:

- An entry is the event itself (`type`, `payload`, `timestamp` and IDs such as `threadId` and `streamId`) plus a `level`.
- Await `controller.dispose()` before your process exits. It drains pending writes and closes the transports.
- Replace `ScriptedProvider` with your real model; the logger does not depend on it.

## When to use it

- **Use the logger** for local development, debugging and plain JSON logs you ship to a log service.
- **Use [OpenTelemetry](../integrations/opentelemetry.md)** for traces with spans and timing in an observability backend.

## Set the level

```ts
const logger = new LoggerPlugin({ level: "debug" });
```

The default is `info`: lifecycle events and model responses. `debug` adds input messages, full model requests, text and reasoning deltas, tool progress and token usage, which is a lot of output. A suspended run logs at `warn`, and an event that carries an error at `error`.

## Write to files

Entries go to the console unless you set `transports`. `FileTransport` appends JSON Lines to a file, and `groupBy` splits them by Session, Thread or stream:

```ts
import { ConsoleTransport, FileTransport, LoggerPlugin, logGroup } from "@tessar/logger";

const logger = new LoggerPlugin({
  transports: [
    new ConsoleTransport(),
    new FileTransport({ path: "./logs/app.jsonl", groupBy: logGroup.session }),
  ],
});
```

- With `logGroup.session`, entries go to `logs/sessions/<sessionId>/<threadId>.jsonl`. Entries without those IDs go to `path` itself.
- Parent directories are created for you.
- Use a separate file for each process or worker thread.
- `transports: []` turns output off.

## Send logs somewhere else

A transport is any object with `write(entry)` and an optional `close()`:

```ts
import { LoggerPlugin, type LogEntry, type LogTransport } from "@tessar/logger";

class HttpTransport implements LogTransport {
  readonly #url: string;
  constructor(url: string) {
    this.#url = url;
  }
  async write(entry: LogEntry): Promise<void> {
    await fetch(this.#url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(entry),
    });
  }
}

const logger = new LoggerPlugin({
  level: "warn",
  transports: [new HttpTransport("https://logs.example.com/ingest")],
});
```

- The logger owns its transports and calls `close()` when the Controller is disposed.
- A transport that throws is reported as a diagnostic. Other transports still get the entry, and the run continues.
- Entries at `debug` can contain user messages and full model requests. Check what you send to a third party.

## Load it from a plugin directory

The package's default export is a logger with default options, so a host using `PluginManager` can install it by name:

```ts
await manager.install("@tessar/logger");
```

See [Package and load plugins](authoring.md).

## Next

| Goal | Start here |
| --- | --- |
| Trace runs in an observability backend | [OpenTelemetry](../integrations/opentelemetry.md) |
| Write your own hook-based plugin | [Plugins and hooks](plugins-and-hooks.md) |
| See what each event carries | [Events and hooks](../reference/events-and-hooks.md) |

The [`@tessar/logger` README](../../../plugins/logger/README.md) has the full API: options, levels per event, file grouping and the `LogTransport` contract.
