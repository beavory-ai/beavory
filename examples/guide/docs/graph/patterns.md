---
title: Choose a pattern
description: "Decide between a graph and an Agent, a route and a node, one node and two."
---

# Choose a pattern

Most workflows can be built in several ways. These tables help you pick the simple one.

## Choosing the right pattern

### Quick reference

| You want | Write |
| --- | --- |
| Run `b` after `a` | `.edge("a", "b")` |
| Choose the next node from the state | `.edge("a", route, TARGETS)` |
| Run `b` and `c` at the same time | `.edge("a", ["b", "c"])`, `.start(["b", "c"])` or a route that returns `["b", "c"]` |
| Run `d` once `b` and `c` have both finished | `.edge(["b", "c"], "d")` |
| Repeat a node | A route that returns it again, with a counter in state |
| End a branch | `END` as an edge target or a route's return value |
| Wait for a person | `ctx.suspend()` in a node, `.interruption()` on the graph |
| Give every node per-run data that is not state | `contextSchema` on the graph, `{ context }` on the call |

### When does the next node run?

| Edge | The target runs |
| --- | --- |
| Fixed edge `.edge(a, b)` | In the step after `a`'s step |
| Route `.edge(a, route, targets)` | In the step after `a`'s step, after the whole step has merged |
| Fan-out `.edge(a, [b, c])` | Both in the step after `a`'s step, on the same snapshot |
| Fan-in `.edge([b, c], d)` | In the step after the later of `b` and `c` finishes |

### Graph or Agent loop?

| | Agent loop | Graph |
| --- | --- | --- |
| Who decides the next action | The model | Your code: edges and routes |
| Good for | Open-ended tasks, conversations, picking among tools | Known processes with fixed steps, checks and approvals |
| Pauses for a person | A tool that suspends, answered through the Agent | `ctx.suspend()` in a node, answered with `{ resume }` |
| Progress you can store and list | Threads, with a Controller and storage | Runs and steps, with a `GraphStore` |

Combine them: let a node call an Agent for the part that needs judgment, and keep the order of the work in the graph.

### Route or logic inside a node?

| Put it in a route when | Put it in a node when |
| --- | --- |
| It chooses which node runs next | It computes a value other steps read |
| It reads state and nothing else | It needs I/O, an Agent call or `await` |
| You want it drawn as a branch in `toMermaid()` and visible as its own step | The choice only changes how the node does its own work |

A node can make a decision and store it, as `analyze` stores `ready`, and a route can then act on it. That keeps the route synchronous and the decision visible in the step's update.

### When to split a node

Split a node into two when:

- the parts can run in parallel, such as independent checks;
- a part may need a person's answer, because the paused node's own work is not repeated after resume, only its answer is merged;
- you want to retry, loop back to or skip one part;
- one part calls a model and the other is plain code you want to test without one.

Keep work in one node when the parts always run together and share local values that do not belong in state. Every node adds a step, a stored step record and an event, and everything one node passes to the next has to go through state.
