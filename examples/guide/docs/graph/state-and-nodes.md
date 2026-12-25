---
title: State, nodes and routes
description: "Declare what the steps share, and write nodes that return updates."
---

# State, nodes and routes

A graph has three parts: a state that all steps share, nodes that do the work, and edges or routes that choose the next node.

## Core principles

### State from schemas

A graph's state is one object. You declare each field with a reducer that takes the field's zod schema:

| Reducer | Run input | Starts as | A node's update | Use it for |
| --- | --- | --- | --- | --- |
| `last(schema)` | The schema's input; required unless the schema accepts `undefined`, as `.optional()` and `.default()` do | The input value, or `undefined` | Replaces the value | A value one node owns: a summary, a decision, an ID |
| `append(item)` | An optional array of items | The input array, or `[]` | Adds one item, or every item of an array | Lists that grow: notes, findings, a log |
| `reduce(schema, fn, initial)` | Optional, the schema's input | The input value, or `initial` parsed by the schema | `fn(current, update)` | Totals, counters, merged objects |

- **Types come from the schemas.** Nodes read each field as its schema's output, and callers pass its input; you never write a type argument. `StateOf<typeof state>` is the state a node reads. `UpdateOf<typeof state>` is what it returns: every field is optional, and an `append()` field takes one item or an array.
- **Every write is checked.** The run input is parsed by the composed schema, and each update is parsed field by field when its step merges. A field set to `undefined` is not a write, so `{ summary: undefined }` leaves `summary` as it was.
- **`reduce()` checks its start.** `initial` must match the schema, or `reduce()` throws `InvalidConfiguration`. `fn` gets parsed values and must return JSON.
- **State is JSON.** Schema outputs must be JSON (strings, numbers, booleans, `null`, arrays and plain objects), because runs are [stored](storage.md#use-a-graph-store) and [checkpointed](suspend-and-resume.md#wait-for-a-person). Keep Dates, class instances and functions out of it.
- **`resume` and `recover` are reserved.** `run({ resume })` continues a paused run and `run({ recover })` a crashed or failed one, so no field can have those names: `new Graph()` throws `GraphInvalid`.

### Nodes return updates

A node is a function `(state, ctx) => update`, sync or async. It reads a frozen snapshot of the state and returns only the fields it changes. It never mutates the state; the graph merges the update after the step.

- Returning nothing, or `{}`, changes nothing.
- An update that is not an object, writes a field that is not in the state, or fails a field's schema fails the run with core's `InvalidData` (`details.target` `"update"`, `details.node`).
- `ctx.signal` aborts when the run is cancelled or another node of the same step fails. Pass it to every Agent call and `fetch`.
- `ctx.progress(value)` sends a live value to [`stream()`](streaming.md#read-a-runs-events) as a `node.progress` event. `ctx.step` is the step index, from 0. `ctx.context` is the [run context](context-and-input.md#pass-run-context).
- `ctx.suspend(definition, payload)` pauses the run for a person; see [Wait for a person](suspend-and-resume.md#wait-for-a-person).

### Routes are synchronous, pure functions

A route reads the state and returns the name of the next node. You pass it to `.edge(from, route, targets)` with the list of every target it may return. Write it as a named function next to that list, as `routes.ts` does:

- Typing the return as `(typeof TARGETS)[number]` lets TypeScript reject a target that is not in the list.
- The graph calls a route synchronously and does not await it. Do slow work, such as an Agent call or a database query, in a node and store the result in state. The route then only reads it, as `afterAnalyze` reads `ready`.
- Keep routes pure: no writes, no network, no randomness. A route has no way to return an update, and a pure route is a one-line test.

### Steps

A graph runs in steps. In each step, every node that is ready runs at the same time on the same snapshot. When they have all finished, their updates merge in the order you added the nodes with `.node()`, not the order they finished. The routes and edges of those nodes then pick the nodes of the next step. [How a run executes](execution.md#step-by-step) walks through it in detail.
