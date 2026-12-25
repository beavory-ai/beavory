---
title: Logger
description: LoggerPlugin, its transports and log entries, from @beavory/logger.
---

# Logger

`@beavory/logger` writes the runtime's events as structured entries. This page lists the API; see the [Logger guide](../plugins/logger.md) for examples.

## Usage example

```ts
import { ConsoleTransport, FileTransport, LoggerPlugin, logGroup } from "@beavory/logger";

const logger = new LoggerPlugin({
  level: "debug",
  transports: [new ConsoleTransport(), new FileTransport({ path: "./logs/app.jsonl", groupBy: logGroup.session })],
});
```

Pass it in the Controller's `plugins`. The package's default export is a `LoggerPlugin` with the default options.

## new LoggerPlugin()

```ts
new LoggerPlugin(options?: LoggerOptions)
```

| `LoggerOptions` field | Type | Default | Description |
| --- | --- | --- | --- |
| `level` | `LogLevel` | `"info"` | Lowest level written: `"debug"`, `"info"`, `"warn"` or `"error"`. |
| `transports` | `readonly LogTransport[]` | one `ConsoleTransport` | Where entries go. `[]` turns output off. |

The plugin owns its transports and closes them when the Controller is disposed. A transport that fails is reported as a `diagnostic` event; the others still get the entry.

## new ConsoleTransport()

```ts
new ConsoleTransport()
```

Writes each entry as one line of JSON to stderr.

## new FileTransport()

```ts
new FileTransport(options: FileTransportOptions)
```

Appends each entry as one line of JSON to a file, and creates missing directories. Use a separate file for each process.

| `FileTransportOptions` field | Type | Default | Description |
| --- | --- | --- | --- |
| `path` (required) | `string` | | Full filename. |
| `groupBy` | `LogGroup` | `logGroup.none` | One file per `logGroup.thread`, `logGroup.session` or `logGroup.stream`, beside `path` and with its extension. Entries without that ID go to `path`. |

## LogTransport

Implement this interface to send entries somewhere else.

### write()

```ts
write(entry: LogEntry): void | Promise<void>
```

Receives every entry at or above the plugin's level.

### close()

```ts
close?(): void | Promise<void>
```

Optional. Called once, when the plugin is disposed.

## LogEntry

A union with one member per event name in `LOGGED_EVENTS`; checking `entry.type` types `entry.payload`.

| Name | Type | Description |
| --- | --- | --- |
| `level` | `LogLevel` | Severity of the entry. |
| `type` | one of `LOGGED_EVENTS` | The event's name; see [Events and hooks](events-and-hooks.md). |
| `timestamp` | `string` | When the event happened. |
| `payload` | the event's payload | Its data. |

The event's IDs, such as `sessionId`, `threadId` and `streamId`, are on the entry too.

## Related

- [Logger guide](../plugins/logger.md)
- [Events and hooks](events-and-hooks.md)
