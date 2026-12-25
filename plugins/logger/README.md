# @beavory/logger

Standalone structured logging plugin for Beavory. Requires Node 24.22.1 or newer.

```sh
npm install @beavory/core @beavory/logger
```

```ts
import { Controller } from "@beavory/core";
import { LoggerPlugin } from "@beavory/logger";

const controller = new Controller({
  id: "app",
  agent,
  plugins: [new LoggerPlugin()],
});
```

For a managed installation, call `manager.install("@beavory/logger")` with the
`PluginManager` from `@beavory/core/plugin`. The default export is a configured
logger instance that loads by package name. See
[Package and load plugins](../../examples/guide/plugins/authoring.md).

## Logger transports

Logger writes JSON lifecycle/error entries to stderr by default. Configure its
minimum level and destinations through `transports`:

```ts
import {
  LoggerPlugin, ConsoleTransport, FileTransport, logGroup,
} from "@beavory/logger";

const logger = new LoggerPlugin({
  level: "debug",
  transports: [
    new ConsoleTransport(),
    new FileTransport({ path: "./logs/app.jsonl", groupBy: logGroup.session }),
  ],
});
// Pass logger in Controller's plugins array and await controller.initialize().
// Await controller.dispose() before exiting to drain logs and close transports.
```

`level` defaults to `info`. Thresholds are `debug < info < warn < error`.
Debug includes input messages, model requests, text/reasoning deltas, tool
progress and model usage; info includes lifecycle events and model responses. Suspension is warn;
events carrying an error are error. Filtering happens before transport delivery.
Omitting `transports` uses ConsoleTransport; `transports: []` disables output.

`FileTransport` requires a full file `path`. It creates parent directories and
appends one JSON object per line. Both `.log` and `.jsonl` contain JSON Lines;
the extension supplied in `path` is reused for grouped files:

| `groupBy` | File, for `path: "./logs/app.log"` |
| --- | --- |
| Omitted or `logGroup.none` | `logs/app.log` |
| `logGroup.thread` | `logs/threads/<threadId>.log` |
| `logGroup.session` | `logs/sessions/<sessionId>/<threadId>.log` |
| `logGroup.stream` | `logs/streams/<streamId>.log` |

An entry missing the required IDs goes to the original `path`, including a
Session event without a Thread. IDs are encoded as portable filenames, while
the original IDs remain in the JSON. Each FileTransport writes in queue order
and combines consecutive entries that are already waiting for the same file.
`write()` completes after its entry is written, and `close()` waits for pending writes.
The transport repairs an incomplete final line before appending. Transports in
one runtime share writer ownership. Use a separate log file for each process or
worker thread.

For another destination, implement the exported `LogTransport` contract:

```ts
interface LogTransport {
  write(entry: LogEntry): void | Promise<void>;
  close?(): void | Promise<void>;
}
```

`LogEntry` is a union with one member per event in the exported `LOGGED_EVENTS`
list, which is exactly what the logger subscribes to. Checking `entry.type`
narrows `entry.payload` to that event's payload:

```ts
import type { LogEntry, LogTransport } from "@beavory/logger";

const errors: LogTransport = {
  write(entry: LogEntry) {
    if (entry.type === "model.error") console.error(entry.payload.error.code);
  },
};
```

LoggerPlugin owns its transports and calls optional `close()` on cleanup. A
failed transport is reported through diagnostics without preventing other
transports from receiving the entry. Custom transport implementations choose
their authentication, payload format and destination. See the
[custom transport example](../../examples/guide/plugins/logger.md#send-logs-somewhere-else).

This is an early 0.x release. See the
[repository](https://github.com/beavory-ai/beavory) for usage and contracts.
