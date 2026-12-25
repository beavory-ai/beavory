---
title: State overview
description: "What Beavory saves, when you need to act, and where to keep each kind of data."
---

# State overview

Beavory saves a conversation's progress while it runs. Each save is a **checkpoint**: a snapshot of the Thread's messages, plugin state and, while an answer is running, exactly where that answer stands. Checkpoints are written at the points a recovery needs, such as before each model call and after a tool returns, and each one replaces the previous one as the Thread's current state in a single atomic step.

Because of checkpoints, an answer can wait days for a person's approval, continue after your process restarts, be recovered after a crash, or be forked to try another direction. By default checkpoints live in memory and disappear with the process; add a storage plugin to the [Controller](../controller/index.md) and they survive restarts. This page explains what is saved, how to continue unfinished work, and the guarantees and limits you need to know before you rely on it.

## When you need to think about state

Most of the time checkpoints work without your involvement. These are the situations where you decide what happens:

| Situation | What Beavory does | What you do |
| --- | --- | --- |
| A tool or hook asks a person for input | Saves the question and pauses | Call `session.resume()` with the answer, now or after a restart |
| Your process restarts between conversations | Nothing; the conversations are in storage | Restore Sessions with `controller.getSession()` |
| Your process crashes while an answer is running | Leaves the answer marked active in the Thread | Call `session.recover()` or `session.abort()`, or for a direct call `agent.generate({ recover })` or `agent.abort()` |
| An answer fails, for example on a provider rate limit | Ends it as `failed` and keeps its input in the Thread | Call `session.recover()` to [retry it](../agents/errors-and-retries.md#retry-a-failed-execution), or send new input |
| The crash happened while waiting for the model | Refuses to guess whether the provider finished | Register a `model.recover` hook, or abort |
| The crash happened while a tool was running | Refuses to guess whether the tool's action happened | Give the tool a `recovery`, or accept `ToolOutcomeUnknown` |
| Two processes write the same Thread | Lets one hold a lease; the other gets `OwnerActive` | Route a conversation to one process, or retry later |
| You want to try another direction | Copies the Thread at a checkpoint | Call `session.thread.fork()` |

## Choosing where to keep data

| Data | Keep it in | Rewinds and forks with the conversation | Notes |
| --- | --- | --- | --- |
| Messages and tool results | The Thread, automatically | Yes | Read with `getHistory()` |
| Plugin data about one conversation: counters, summaries, flags | Thread plugin state, `beavory.state.define()` | Yes, per the `fork` rule | Saved with checkpoints |
| Scratch data for one answer or turn | `context.state.withOwner({ type: "stream", id })` | Dropped when the answer ends | |
| Settings for a user's Session or for the Agent | `context.state.owned({ type: "session", id })` | No | Compare-and-set; not atomic with checkpoints |
| Logs, audits, classifier results | Independent records, `defineRecord` and `storage.records` | No | Append-only, typed by a schema, listed by namespace and scope |
| Queues, claims, data you query by many fields | Your plugin's own tables | No | You own the schema and migrations |

## In this section

| Page | What it covers |
| --- | --- |
| [Checkpoints](checkpoints.md) | What is saved while an Agent works, and when. |
| [Recover after a crash](recovery.md) | Continue an answer that was cut off, without repeating a model call or a tool. |
| [Several processes](leases.md) | How one writer per conversation is kept, and what each storage backend guarantees. |
| [Plugin state](plugin-state.md) | Let a plugin remember values that belong to a conversation, a run or an Agent. |
| [Records](records.md) | Store your own JSON documents next to the conversations. |

## Related

| Goal | Start here |
| --- | --- |
| Store state in libSQL, PostgreSQL or MongoDB | [Storage](../../integrations/storage.md) |
| Write a tool that asks for approval | [Tools](../agents/tools/index.md) |
| Pause from a hook, or retry a model call on recovery | [Plugins and hooks](../../plugins/plugins-and-hooks/index.md) and [Reference: Decisions](../../reference/decisions.md) |
| Run an outside action at most once from a plugin | [Reference: effects](../../reference/plugin.md#effects) |
| Hold a conversation and switch threads | [Sessions](../sessions/index.md) |
| Write your own storage backend | [Reference: Storage](../../reference/storage.md) |

For every method, see the [Thread](../../reference/thread.md), [Session](../../reference/session.md) and [Storage](../../reference/storage.md) references.
