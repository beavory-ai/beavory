---
title: Hooks
description: "Change prompts, block tool calls, control the loop and guard Sessions."
---
# Hooks

A hook is a function that Beavory calls at a fixed point of a run. What it returns can change what happens next.

## Write a hook

A hook handler receives two arguments: the event and a context. What it may return depends on the event's kind.

```ts
beavory.hook(tool.before, (event, execution) => {
  event.type;            // "tool.before"
  event.payload;         // { tool, toolCallId, toolExecutionId, arguments }
  event.threadId;        // which conversation
  event.streamId;        // which execution
  execution.signal;      // aborted when the execution is cancelled
  execution.state;       // plugin state
  execution.context;     // the execution's validated `context`, or null
  return undefined;      // abstain: let the call go on
});
```

Event names are plain strings. Import them from `@beavory/core` in groups for autocomplete: `context`, `input`, `stream`, `turn`, `model`, `provider`, `message`, `tool`, `thread`, `session`, plus `ready`, `shutdown` and `diagnostic`. `tool.before === "tool.before"` and `thread.beforeDelete === "thread.before-delete"`.

### The four kinds of hooks

| Kind | Examples | Your handler returns | With several handlers | If it throws |
| --- | --- | --- | --- | --- |
| Notification | `tool.end`, `text.delta`, `stream.end` | Nothing; the value is ignored | Every handler runs | Reported as a diagnostic; the run continues |
| Transformation | `context.prepare`, `tool.prepare`, `tool.result`, `input.prepare` | A replacement payload, or nothing to keep it | Each handler gets the previous handler's result | The operation fails |
| Decision | `tool.before`, `turn.decision`, `stream.before`, `thread.before-delete` | A decision such as `ToolDecision.deny(reason)`, or nothing to abstain | Merged; a denial or stop wins | The operation fails |
| Barrier | `shutdown` | Nothing; the work is awaited | Every handler runs, even after cancellation | The error is not swallowed |

Payloads are frozen. A transformation returns a new object, usually by spreading the old one: `({ ...event.payload, instructions })`.

During a run, Beavory awaits every handler, notifications included. A notification that writes to a slow destination slows the run by that much on every event. Queue or batch slow work yourself, as a log shipper would.

### The hooks most plugins need

| Hook | Runs | Use it to |
| --- | --- | --- |
| `input.prepare` | Once, before new input is stored | Rewrite input, answer it without the model, or reject it |
| `context.prepare` | Before every model request, so once per turn | Add instructions, hide tools, trim what the model sees |
| `tool.prepare` | Before each tool call is checked | Fill in or clamp arguments |
| `tool.before` | Before each tool call runs | Block, stop, or ask a person |
| `tool.result` | After each tool call, before the result is stored | Redact or shorten what the model reads |
| `tool.end`, `model.end`, `stream.end` | After the fact | Log, measure, notify |
| `turn.decision` | After each turn | Force another turn, or stop the loop |
| `model.recover` | After a failed model call | Retry on errors you know are temporary |

### Hook points in a run

A run that calls one tool passes these points, in this order. Notifications are left out except where they help you place the others:

```text
input.prepare           transform or answer the new input
stream.started
stream.before           allow, stop or suspend the whole execution
  turn.start
  model.select          pick another model for this request
  context.prepare       change the request the model sees
  provider.request      change the provider-specific request
  model.response        change the model's response
  message.prepare       change a message before it is stored
  for each tool call:
    tool.prepare        rewrite the arguments
    tool.before         allow, deny, stop or suspend this call
    tool.start
    tool.result         rewrite the result
    tool.end
  turn.end
  turn.decision         run another turn, end, or stop
stream.end
```

When a model call fails, `model.error` and then `model.recover` run, and `model.recover` may retry. Session and Thread operations have their own gates: `session.model.before-change`, `session.thread.before-switch`, `thread.before-fork`, `thread.before-rename` and `thread.before-delete`. A fork runs `thread.prepare` with `{ id?, scope, metadata? }`, then `thread.started` for the new Thread and `thread.forked`; its `thread.prepare` may set `id` (when none was given) and `metadata`. The handler cannot tell a fork from a create, so `title`, `instructions` and `messages` it returns are dropped on a fork, which keeps its source's: a plugin that sets a default title at create does not break forks. A changed `scope` fails with `ThreadScopeMismatch`; a changed supplied `id` or any other key fails with `InvalidConfiguration`. Every event, its payload and its context are listed in [Events and hooks](../../reference/events-and-hooks.md).

## Order between plugins

Handlers for one event run in a fixed order: plugins in the order of the Controller's `plugins` array, and inside a plugin in the order it registered them. A plugin attached later with `controller.plugins.attach()` comes after all of them.

How the results combine depends on the kind:

- **Transformations** form a chain. Each handler receives the payload as the previous one returned it, so the last plugin has the last word.
- **Decisions** merge one by one. `deny` and `stop` are final: the chain ends and later handlers are not called. `suspend` also ends the chain. A plain `allow` never replaces an earlier decision, so a permissive plugin cannot overturn a strict one. Otherwise the latest decision wins, and returning nothing abstains.
- **Notifications and barriers** all run. Their order matters only for side effects.

For example, with three plugins on `tool.before`, where the first allows, the second denies and the third would allow, the first two are called and the call is denied. The third never runs.

The handlers are fixed when an execution starts. Attaching or detaching a plugin affects the next execution, and a resumed or recovered execution consults only the handlers it started with. So a `model.recover` handler must be attached before the execution it should recover begins. Instruction sections sort by `order`, not by plugin order. The values each decision event accepts are listed in [Decisions](../../reference/decisions.md).

## When a hook fails

What a thrown error does depends on the kind:

| In a | A thrown error | The run |
| --- | --- | --- |
| Notification | Is reported as a `diagnostic` event | Continues |
| Transformation, such as `context.prepare` | Fails the operation | Ends with status `"failed"`; the error is on `result.error` |
| Decision, such as `tool.before` | Fails the operation, not only the one call | Ends with status `"failed"` |
| Session or Thread gate | Is thrown to the caller of that operation | No execution involved |

A decision value an event does not accept, such as `deny` from `turn.decision`, fails with `InvalidHookResult`. So does a `suspend` decision without a registered interruption's identity; always build one with `execution.suspend()`. After an execution is cancelled, transformation and decision handlers are no longer called; notifications and barriers still are.

To see failures from notifications and cleanups, hook `diagnostic`. A `diagnostic` handler that throws is ignored, so it cannot loop.

## Prompts and input

Hooks can change what goes to the model, without a change to the Agent.

### Change what the model sees

`context.prepare` receives the complete request for the next model call: `instructions`, `messages`, `tools`, `model` and `options`. Return a changed copy to change what the model sees. It runs before every model request, so a value you compute there, like the time, stays current through a long run.

#### Add instructions

`buildInstruction()` takes sections and sorts them by `order`, lowest first, with a missing `order` counted as 0 and ties broken by ID. Position therefore does not depend on which plugin registered first. Put stable text low and text that changes on every request high, so providers that cache the start of a prompt can reuse it. Section IDs must be unique across the final instruction, and `buildInstruction()` throws `InvalidConfiguration` on a duplicate, so prefix them with your plugin ID.

#### Give the model the current time and environment

A model does not know today's date or which machine it runs on. This plugin adds both to every request:

```ts
// environment-context.ts
import { arch, platform, release } from "node:os";
import { buildInstruction, context, type Plugin, type PluginContext } from "@beavory/core";

const ENVIRONMENT_ORDER = 1000;

export class EnvironmentContextPlugin implements Plugin {
  readonly id = "environment-context";

  setup(beavory: PluginContext): void {
    beavory.hook(context.prepare, event => ({
      ...event.payload,
      instructions: buildInstruction([
        ...event.payload.instructions.sections,
        {
          id: this.id,
          order: ENVIRONMENT_ORDER,
          content: [
            '<environment-context>',
            `Current time (UTC): ${new Date().toISOString()}`,
            `Time zone: ${Intl.DateTimeFormat().resolvedOptions().timeZone}`,
            `Operating system: ${platform()} ${release()}`,
            `Architecture: ${arch()}`,
            `Node.js: ${process.version}`,
            `Working directory: ${process.cwd()}`,
            `</environment-context>`
          ].join("\n"),
        },
      ]),
    }));
  }
}
```

- The time stays current through a long conversation, and old times do not pile up in the history.
- The values describe the machine that runs Beavory. On a server, that is not the user's device; for the user's time zone, pass it in `context` and read `execution.context`, as shown below.
- `order` 1000 puts the section last. Keep text that changes on every request at the end, so providers can cache the start of the prompt.
- Everything in the section goes to the model provider. Do not add environment variables or credentials.

#### Hide tools for some requests

Filter `tools` to take tools away from the model for a request. This plugin hides refunds from users on the free plan:

```ts
import { context, type Plugin } from "@beavory/core";

const planTools: Plugin = {
  id: "plan-tools",
  setup(beavory) {
    beavory.hook(context.prepare, (event, execution) => {
      const plan = (execution.context as { plan?: string } | null)?.plan;
      if (plan !== "free") return;
      return { ...event.payload, tools: event.payload.tools.filter(tool => tool.name !== "issue_refund") };
    });
  },
};
```

You can remove tools but not add them: a request that names a tool nobody registered fails with `UnknownTool`. Changing `model` here fails with `ModelContextIncompatible`; choose models in `model.select` instead. A hidden tool is still registered, so if the model calls it anyway from an earlier turn, `tool.before` is where you refuse it.

#### Pass request data to hooks

`agent.generate(input, { context })` and `agent.stream(input, { context })` take a JSON object that every execution and decision hook reads as `execution.context`:

```ts
const result = await agent.generate("Refund order 42.", { context: { plan: "free", userId: "u-7" } });
```

Use it for facts your app knows and the model should not decide: the user's plan, their locale, a request ID. Give the Agent a `contextSchema` (a Zod schema) to check it: an invalid value rejects the call with `InvalidData` before anything runs, and hooks see the parsed value, defaults included. Without a schema any plain JSON object is accepted, and `execution.context` is `null` when no context was passed.

The context is saved in the checkpoint while the execution lives, so a resume or recovery, even in a new process, sees it without passing it again. Pass `context` to a continuation to replace it. It is not part of the conversation, but it is not transient either: every checkpoint the execution writes stores it, and they stay in the Thread's history (`listCheckpoints`, `getCheckpoint` and the HTTP checkpoint routes) until the Thread is deleted, and in the database until you `purge()` it. Only the `Terminal` checkpoint has `execution: null`. Do not put secrets in it. Hooks that run while the execution ends, such as `turn.end`, `tool.end` and `stream.end`, and `stream.error` handlers still see it.

#### What context.prepare does not change

`context.prepare` changes only the request. The stored conversation stays as it was, so a section you add is not in the history and the next request starts from the original again. To change what is stored, use `message.prepare` for messages or `tool.result` for tool results.

### Handle input before the model sees it

`input.prepare` runs once when new input arrives, before it is stored and before the execution starts. Return one of the `InputDecision` helpers:

```ts
import { AssistantMessage, MessageCodec, input, InputDecision, type Plugin } from "@beavory/core";

const slashCommands: Plugin = {
  id: "slash-commands",
  setup(beavory) {
    beavory.hook(input.prepare, event => {
      const first = event.payload.messages[0]?.content[0];
      if (first?.type === "text" && first.text === "/help")
        return InputDecision.handled({
          output: [MessageCodec.encode(new AssistantMessage("Commands: /help, /reset"))],
        });
    });
  },
};
```

- `InputDecision.handled({ output })` answers without calling the model. The execution completes with `output`, which is stored; the input itself is not.
- `InputDecision.continue(messages)` replaces the input, for example to strip a prefix or attach metadata. What you return is what gets stored.
- `InputDecision.reject(error)` refuses the input. `agent.generate()` throws the error, built from the `ErrorInfo` you pass (use `errorInfo(new BeavoryError(code, message, { source: "application" }))`), and nothing is stored.
- Returning nothing keeps the input unchanged.

## Tool calls

Every tool call passes through hooks, also for tools you did not write. This is the place for rules.

Each tool call passes three hooks: `tool.prepare` may rewrite its arguments, `tool.before` decides whether it runs, and `tool.result` may rewrite what comes back. All three see tools you did not write, including tools from other plugins.

### Rewrite arguments with tool.prepare

The payload is `{ tool, toolCallId, toolExecutionId, arguments }`. Return a copy with new `arguments` to change what the tool receives:

```ts
import { tool, type Plugin } from "@beavory/core";

const MAX_PAGE_SIZE = 50;

const pageLimit: Plugin = {
  id: "page-limit",
  setup(beavory) {
    beavory.hook(tool.prepare, event => {
      const limit = Number(event.payload.arguments.limit);
      if (event.payload.tool.name !== "search_orders" || !(limit > MAX_PAGE_SIZE)) return;
      return { ...event.payload, arguments: { ...event.payload.arguments, limit: MAX_PAGE_SIZE } };
    });
  },
};
```

The new arguments are stored on the call, then checked against the tool's `inputSchema`. Arguments that fail the schema never reach `tool.before` or the tool: the model gets `Tool failed:` followed by the validation errors as the result and can try again.

### Decide with tool.before

`tool.before` gets the same payload after the arguments passed the schema. `arguments` is still the JSON the model sent, not the parsed input, so schema defaults and transforms are not applied yet. Return one of:

| Return | What happens |
| --- | --- |
| Nothing, or `ToolDecision.allow()` | The call runs, unless another handler decides otherwise. |
| `ToolDecision.deny(reason)` | The call is skipped. The model gets `reason` as the tool result and the run continues. `tool.start` does not fire; `tool.end` fires with `status: "denied"`. |
| `ToolDecision.stop(reason)` | The whole execution ends with status `"stopped"`. `stream.end` carries `reason`; open tool calls are closed with an `Execution stopped` result. |
| `execution.suspend(definition, payload?)` | The execution pauses until a person answers. Pass a payload only when the definition has a `payloadSchema`. See [Suspend and resume](suspend-and-resume.md). |

Write the `deny` reason for the model, not for a log: it reads it and decides what to say next. Say what happened and what it may do instead, as the [quickstart](index.md#quickstart) does. After a `stop`, `agent.generate()` resolves with `status: "stopped"` and the reason in `result.reason`; `stream.end` carries the same outcome when you stream.

### Rewrite results with tool.result

`tool.result` receives the tool message that will be stored and sent to the model. Return a new one to redact or shorten it:

```ts
import { tool, type Plugin } from "@beavory/core";

const redactEmails: Plugin = {
  id: "redact-emails",
  setup(beavory) {
    beavory.hook(tool.result, event => ({
      ...event.payload,
      content: event.payload.content.map(part =>
        part.type === "text" ? { ...part, text: part.text.replace(/\S+@\S+/g, "[email]") } : part),
    }));
  },
};
```

Unlike `context.prepare`, this changes the stored history: the model and every later reader see the rewritten result. The returned message must keep `role: "tool"` and the same `toolCallId`, or the run fails with `InvalidMessage`. `tool.result` runs for denied and failed calls too, so check `event.payload` before assuming a successful result. Structured results arrive as `data` parts, not text.

To only observe results, use the `tool.end` notification. It carries `status` (`succeeded`, `failed` or `denied`), the result and, for a failure, `error`.

### Keep an audit log of tool calls

`tool.end` runs after each tool call, with its status and times. This plugin writes one line of JSON per call to a file:

```ts
// audit-log.ts
import { open } from "node:fs/promises";
import { tool, type Plugin, type PluginContext } from "@beavory/core";

export class AuditLogPlugin implements Plugin {
  readonly id = "audit-log";
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  async setup(beavory: PluginContext): Promise<() => Promise<void>> {
    // Opened here, so a path that cannot be written fails at startup, not at the first tool call.
    const file = await open(this.path, "a");

    beavory.hook(tool.end, async event => {
      const { toolName, toolExecutionId, status, startedAt, endedAt, error } = event.payload;
      await file.appendFile(JSON.stringify({
        time: event.timestamp,
        scope: event.scope ?? {},
        threadId: event.threadId,
        toolExecutionId,
        toolName,
        status,
        durationMs: startedAt && endedAt ? Date.parse(endedAt) - Date.parse(startedAt) : null,
        error: error?.message ?? null,
      }) + "\n");
    });

    return () => file.close();
  }
}
```

```ts
new AuditLogPlugin("./tool-calls.jsonl")
```

```json
{"time":"2026-12-25T09:12:03.120Z","scope":{"userId":"u1"},"threadId":"t-42","toolExecutionId":"…","toolName":"issue_refund","status":"succeeded","durationMs":184,"error":null}
```

- `setup()` is `async` and opens the file, so a wrong path stops the application at startup. The function it returns closes the file when the Controller is disposed, after running answers have finished.
- `tool.end` is a notification: if writing fails, the run goes on and the error is reported as a `diagnostic` event.
- The log has no arguments and no results, because they can hold personal data. Add only the fields you may keep.
- After a crash, the line of a call that was running can be missing. For a complete record, read the [stored tool executions](../../reference/thread.md).

For logs of the whole run, not only tools, use the [Logger](../logger.md) plugin.

## Control the loop

The Agent normally decides when it is done. A plugin can overrule it.

### Run another turn or stop with turn.decision

After every turn, `turn.decision` receives `{ turnId, hadTools }`. By default the run continues when the model called tools and completes when it did not. `TurnDecision.continue()` forces another turn even without tool calls, for example to make the model check its own answer. `TurnDecision.stop(reason)` ends the execution as `"stopped"`. Agent `limits` (`maxTurns`, `maxModelAttempts`, `maxToolCalls`) still apply and end the execution as `"stopped"` when reached.

### Retry failed model calls with model.recover

When a model call fails, `model.recover` receives `{ attemptId, error }`. Return `{ decision: "retry" }` to call the model again, `{ decision: "deny" }` or nothing to let the error fail the execution:

```ts
import { model, type Plugin } from "@beavory/core";

const MAX_RETRIES = 2;
const HTTP_TOO_MANY_REQUESTS = 429;

const retryRateLimits: Plugin = {
  id: "retry-rate-limits",
  setup(beavory) {
    const retries = new Map<string, number>();
    beavory.hook(model.recover, event => {
      const { error } = event.payload;
      const count = (retries.get(event.streamId!) ?? 0) + 1;
      retries.set(event.streamId!, count);
      if (error.source === "provider" && error.details?.status === HTTP_TOO_MANY_REQUESTS && count <= MAX_RETRIES)
        return { decision: "retry" };
    });
  },
};
```

Decide from `error.code`, `error.source` and `error.details` (for an HTTP error from the OpenAI SDK, `details.status` holds the status code); `error.retryable` is `true` for an error with HTTP status 408, 429 or 500 and above, such as an OpenAI SDK error, and for an error that sets `retryable` itself (see [ErrorInfo](../../reference/errors.md#errorinfo)). Every retry counts against `maxModelAttempts`. Wait before retrying yourself if the provider needs it.

### Choose the model with model.select

`model.select` runs before each model request with `{ model }`, the model the execution would use. Return `{ decision: "select", model: { providerId, modelId } }` to use another model from a provider registered on the Controller, for example a cheaper model for short follow-up turns. The selected model becomes the execution's model from that request on: `context.prepare` sees it, and later `model.select` calls receive it as `model`.

## Make it your own

| You want to | Start from | Change |
| --- | --- | --- |
| Tell the model who the customer is and what they bought | `EnvironmentContextPlugin` | Load the customer with an ID from `execution.context` |
| Hide internal tools from some users | [Hide tools](#hide-tools-for-some-requests) | Check a role instead of a plan, and refuse the call in `tool.before` as well |
| Keep card numbers out of the history | [Rewrite results](#rewrite-results-with-toolresult) | Replace the pattern |
| Send failed tools to your alert channel | `AuditLogPlugin` | Check `status === "failed"` and call your service instead of writing a file |
| Make the model check its answer once | [`turn.decision`](#run-another-turn-or-stop-with-turndecision) | Continue once, and count it in [plugin state](state.md) |

## Session gates

Not everything happens inside a run. These hooks guard what users do with their conversations.

The operation gates are decision hooks for actions your app or a client takes outside a run: changing a Session's model, switching, forking, renaming or deleting a Thread. They accept `allow` and `deny`. A denial throws `OperationDenied` with your reason to the caller:

```ts
import { thread, type Plugin } from "@beavory/core";

const keepThreads: Plugin = {
  id: "keep-threads",
  setup(beavory) {
    beavory.hook(thread.beforeDelete, () => ({ decision: "deny", reason: "Threads are kept for audits." }));
  },
};
// await session.thread.delete("t-1") → throws OperationDenied: Threads are kept for audits.
```

The context of these hooks has `session` or `thread`, and the payload says which Thread and what change. Use them for rules about data, not for authentication: who may call the operation at all is your server's job.
