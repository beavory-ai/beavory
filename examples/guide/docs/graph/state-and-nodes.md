---
title: Nodes and routes
description: "Build a chain, a router, a loop or parallel branches, with a complete example of each."
---
# Nodes and routes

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
- **Every write is checked.** The run input is parsed by the composed schema, and each update is parsed field by field when its step merges. A field set to `undefined` is not a write, so `{ summary: undefined }` leaves `summary` as it was. A schema's `.default()` fills in the run input; it never overwrites a field that a node leaves out.
- **`reduce()` checks its start.** `initial` must match the schema, or `reduce()` throws `InvalidConfiguration`. `fn` gets parsed values and must return JSON.
- **State is JSON.** Schema outputs must be JSON (strings, numbers, booleans, `null`, arrays and plain objects), because runs are [stored](storage.md#give-the-graph-a-storage) and [checkpointed](suspend-and-resume.md#wait-for-a-person). Keep Dates, class instances and functions out of it.
- **`resume` and `recover` are reserved.** `run({ resume })` continues a paused run and `run({ recover })` a crashed or failed one, so no field can have those names: `new Graph()` throws `GraphInvalid`.

### Nodes return updates

A node is a function `(state, ctx) => update`, sync or async. It reads a frozen snapshot of the state and returns only the fields it changes. It never mutates the state; the graph merges the update after the step.

- Returning nothing, or `{}`, changes nothing.
- An update that is not an object, writes a field that is not in the state, or fails a field's schema fails the run with core's `InvalidData` (`details.target` `"update"`, `details.node`).
- `ctx.signal` aborts when the run is cancelled or another node of the same step fails. Pass it to every Agent call and `fetch`.
- `ctx.progress(value)` sends a live value to [`stream()`](streaming.md#read-a-runs-events) as a `node.progress` event. `ctx.step` is the step index, from 0. `ctx.context` is the [run context](index.md#pass-run-context).
- `ctx.suspend(definition, payload)` pauses the run for a person; see [Wait for a person](suspend-and-resume.md#wait-for-a-person).

### Routes are synchronous, pure functions

A route reads the state and returns the name of the next node. You pass it to `.edge(from, route, targets)` with the list of every target it may return. Write it as a named function next to that list, as `routes.ts` does:

- Typing the return as `(typeof TARGETS)[number]` lets TypeScript reject a target that is not in the list.
- The graph calls a route synchronously and does not await it. Do slow work, such as an Agent call or a database query, in a node and store the result in state. The route then only reads it, as `afterAnalyze` reads `ready`.
- Keep routes pure: no writes, no network, no randomness. A route has no way to return an update, and a pure route is a one-line test.

### Steps

A graph runs in steps. In each step, every node that is ready runs at the same time on the same snapshot. When they have all finished, their updates merge in the order you added the nodes with `.node()`, not the order they finished. The routes and edges of those nodes then pick the nodes of the next step. [How a run executes](index.md#step-by-step) walks through it in detail.

## Chain

A support ticket comes in: load it, write a reply and save the reply as a draft for the team. The steps never change order, so join them with fixed edges, `.edge(from, to)`.

```mermaid
%% A chain: load the ticket, write a reply, save it.
%% run Ticket T-1042
%% step load | ticketId = "T-1042"; question = "How do I change my delivery address?" | load fetches the ticket and stores the customer's question.
%% step write | ticketId = "T-1042"; question = "How do I change my delivery address?"; reply = "Open Orders, choose your order and select Change address." | The Agent reads the question from the state and writes the reply.
%% step save | ticketId = "T-1042"; question = "How do I change my delivery address?"; reply = "Open Orders, choose your order and select Change address." | save stores the draft in the help desk. It returns nothing, so the state stays the same.
%% end done | ticketId = "T-1042"; question = "How do I change my delivery address?"; reply = "Open Orders, choose your order and select Change address." | END: no node is left, so the run is completed.
flowchart LR
  start(["start"]) --> load
  load --> write
  write --> save
  save --> done(["end"])
```

```ts
import { Agent } from "@beavory/core";
import { END, Graph, last } from "@beavory/graph";
import { z } from "zod";
import { model } from "./model.js";
import { loadTicket, saveDraft } from "./support.js";

const writer = new Agent({
  id: "support-writer",
  model,
  instructions: "Answer the customer's question in a friendly tone. Never promise a refund.",
});

export const reply = new Graph({
  id: "reply",
  state: {
    ticketId: last(z.string()),
    question: last(z.string().optional()),
    reply: last(z.string().optional()),
  },
})
  .node("load", async (s) => {
    const ticket = await loadTicket(s.ticketId);
    return { question: ticket.question };
  })
  .node("write", async (s, ctx) => {
    const result = await writer.generate(s.question!, { outputSchema: z.object({ reply: z.string() }), signal: ctx.signal });
    if (result.status !== "completed") throw new Error(result.error?.message ?? result.status);
    return result.output!;
  })
  .node("save", async (s) => {
    await saveDraft(s.ticketId, s.reply!);
  })
  .start("load")
  .edge("load", "write")
  .edge("write", "save")
  .edge("save", END);

const outcome = await reply.run({ ticketId: "T-1042" });
```

`support.ts` stands for your own code, such as a call to your help desk.

**Output structure**

```ts
// outcome →
// {
//   graphId: "reply",
//   runId: "…",
//   status: "completed",
//   state: { ticketId: "T-1042", question: "How do I change my delivery address?", reply: "Open Orders, …" },
//   interrupts: [],
//   checkpoint: null,
//   error: null,
//   startedAt: "…",
//   endedAt: "…"
// }
```

The outcome holds the state at the end. To see each step's nodes, updates and merged state, read [`stream()`](streaming.md#read-a-runs-events), or [store the run](storage.md#give-the-graph-a-storage) and read its steps.

**Key points**

- `write` reads the question because the update of `load` merged before the next step started.
- `write` passes an [`outputSchema`](../agents/structured-output.md), so `result.output` is `{ reply }`, exactly the update to return. A failed model call does not throw, so the node checks `status` and throws. Otherwise the run would go on without a reply.
- `ticketId` is required in the run input, so nodes read it as a `string`. `question` is empty until `load` has run, so its schema is optional and `write` reads `s.question!`.
- `save` returns nothing: it does work and changes no state.
- Add a node with `.node()` before any edge that names it. Node names are checked by TypeScript, so a typo in an edge does not compile.
- Every node needs an outgoing edge, even if it is only `END`. A node without one rejects the call with `GraphInvalid` before anything runs.

## Routing

A shared inbox gets all kinds of email. A refund request, a bug report and a question each need different work, and an unclear email needs a person. Use a route when the next node depends on what an earlier one found.

[TypeSafe](../typesafe/index.md) makes the decision here. It answers with a label and how sure it is, so your code can act on both:

```mermaid
%% TypeSafe classifies an email; a refund, a bug report and a question each go their own way, and an unclear email goes to a person.
%% run Refund
%% step classify | email = "I was charged twice for order 8841."; kind = "refund"; confidence = 0.97 | TypeSafe is 97% sure that the customer wants money back, so the route picks refund.
%% step refund | email = "I was charged twice for order 8841."; kind = "refund"; confidence = 0.97; result = "Refund request opened for order 8841" | Only refund runs. It opens the refund request.
%% end done | email = "I was charged twice for order 8841."; kind = "refund"; confidence = 0.97; result = "Refund request opened for order 8841" | This branch leads to END. The other three nodes never ran.
%% run Bug report
%% step classify | email = "The app crashes when I upload a photo."; kind = "bug"; confidence = 0.95 | TypeSafe is 95% sure that something is broken, so the route picks bug.
%% step bug | email = "The app crashes when I upload a photo."; kind = "bug"; confidence = 0.95; result = "Issue opened: photo upload crashes" | Only bug runs. It opens an issue for the engineers.
%% end done | email = "The app crashes when I upload a photo."; kind = "bug"; confidence = 0.95; result = "Issue opened: photo upload crashes" | This branch leads to END. The other three nodes never ran.
%% run Question
%% step classify | email = "How long does delivery to Norway take?"; kind = "question"; confidence = 0.96 | TypeSafe is 96% sure that this is a question, so the route picks question.
%% step question | email = "How long does delivery to Norway take?"; kind = "question"; confidence = 0.96; result = "Answered with the delivery times for Norway" | Only question runs. It answers the customer.
%% end done | email = "How long does delivery to Norway take?"; kind = "question"; confidence = 0.96; result = "Answered with the delivery times for Norway" | This branch leads to END. The other three nodes never ran.
%% run Unclear
%% step classify | email = "It did not work out, please sort it."; kind = "refund"; confidence = 0.51 | The best guess is refund, but with only 51% confidence. That is under 0.8, so the route picks person.
%% step person | email = "It did not work out, please sort it."; kind = "refund"; confidence = 0.51; result = "Assigned to the support team" | Nobody gets a wrong refund: a person reads the email first.
%% end done | email = "It did not work out, please sort it."; kind = "refund"; confidence = 0.51; result = "Assigned to the support team" | This branch leads to END. The other three nodes never ran.
flowchart LR
  start(["start"]) --> classify["classify"]
  classify -. "money back" .-> refund
  classify -. "something is broken" .-> bug
  classify -. "asks something" .-> question
  classify -. "not sure" .-> person
  refund --> done(["end"])
  bug --> done
  question --> done
  person --> done
```

```ts
import { END, Graph, last, type StateOf } from "@beavory/graph";
import { TypeSafe, type Questions } from "@beavory/typesafe";
import { z } from "zod";
import { answerQuestion, assignToPerson, openIssue, startRefund } from "./support.js";

const typesafe = new TypeSafe({ model: "jev-latest" });
const MIN_CONFIDENCE = 0.8;

const QUESTIONS = {
  kind: {
    type: "choice",
    instructions: "What does the customer want?",
    criteria: {
      refund: "Money back for an order",
      bug: "Something in the product does not work",
      question: "Information about the product or an order",
    },
  },
} satisfies Questions;

const state = {
  email: last(z.string()),
  kind: last(z.enum(["refund", "bug", "question"]).optional()),
  confidence: last(z.number().default(0)),
  result: last(z.string().optional()),
};

const AFTER_CLASSIFY = ["refund", "bug", "question", "person"] as const;

function afterClassify(s: Readonly<StateOf<typeof state>>): (typeof AFTER_CLASSIFY)[number] {
  if (!s.kind || s.confidence < MIN_CONFIDENCE) return "person";
  return s.kind;
}

export const inbox = new Graph({ id: "inbox", state })
  .node("classify", async (s, ctx) => {
    const { answers } = await typesafe.generate({ state: { email: s.email }, questions: QUESTIONS }, { signal: ctx.signal });
    return { kind: answers.kind.choice, confidence: answers.kind.confidence };
  })
  .node("refund", async (s) => ({ result: await startRefund(s.email) }))
  .node("bug", async (s) => ({ result: await openIssue(s.email) }))
  .node("question", async (s) => ({ result: await answerQuestion(s.email) }))
  .node("person", async (s) => ({ result: await assignToPerson(s.email) }))
  .start("classify")
  .edge("classify", afterClassify, AFTER_CLASSIFY)
  .edge("refund", END)
  .edge("bug", END)
  .edge("question", END)
  .edge("person", END);

const outcome = await inbox.run({ email: "I was charged twice for order 8841." });
```

**Key points**

- **The node decides, the route only reads.** `classify` calls TypeSafe and stores the answer. `afterClassify` turns it into a node name, so you can test it without a network call. An Agent with an `outputSchema` can make the decision too, but gives no confidence.
- A route runs after its node's step, on the state with that step's updates merged.
- It returns one target, `END`, or an array of targets to run together in the next step. An empty array ends that branch.
- The target list is checked while the run executes. A route that returns a target outside it fails the run with `GraphUnknownNode`. `toMermaid()` and `npx @beavory/cli graph draw` draw each listed target as a dashed arrow.
- A node can have a fixed edge and a route at the same time; the next step runs the targets of both.

## Loop

Someone asks a question about your data, and an Agent writes the SQL. The first query often fails: a wrong column, a missing join. Send the database's error back to the Agent and let it try again, with a limit.

A route that returns an earlier node makes the loop:

```mermaid
%% The Agent writes SQL and the database runs it; an error goes back to the Agent, for up to 3 attempts.
%% run The first query fails
%% step writeSql | question = "How many orders came in last week?"; sql = "SELECT COUNT(*) AS orders FROM orders WHERE date > date('now', '-7 days')"; error = null; attempts = 1 | The Agent writes a query. It guesses that the column is called date.
%% step runSql | question = "How many orders came in last week?"; sql = "SELECT COUNT(*) AS orders FROM orders WHERE date > date('now', '-7 days')"; error = "no such column: date"; attempts = 1 | The database rejects it. The node stores the error, and attempts is 1, so the route goes back to writeSql.
%% step writeSql | question = "How many orders came in last week?"; sql = "SELECT COUNT(*) AS orders FROM orders WHERE created_at > date('now', '-7 days')"; error = "no such column: date"; attempts = 2 | The Agent now sees its query and the error, and uses created_at instead.
%% step runSql | question = "How many orders came in last week?"; sql = "SELECT COUNT(*) AS orders FROM orders WHERE created_at > date('now', '-7 days')"; error = null; rows = [{"orders":318}]; attempts = 2 | The query works. error is null, so the route returns END.
%% end done | question = "How many orders came in last week?"; sql = "SELECT COUNT(*) AS orders FROM orders WHERE created_at > date('now', '-7 days')"; error = null; rows = [{"orders":318}]; attempts = 2 | The rows are in the state, after four steps and two model calls.
flowchart TD
  start(["start"]) --> writeSql
  writeSql --> runSql
  runSql -. "query failed" .-> writeSql
  runSql -. "rows, or 3 attempts" .-> done(["end"])
```

```ts
import { Agent } from "@beavory/core";
import { END, Graph, last, reduce, type StateOf } from "@beavory/graph";
import { z } from "zod";
import { query, SCHEMA } from "./database.js";
import { model } from "./model.js";

const MAX_ATTEMPTS = 3;
const AFTER_RUN = ["writeSql", END] as const;

const analyst = new Agent({
  id: "sql-writer",
  model,
  instructions: `Write one SQLite SELECT statement that answers the question.\n${SCHEMA}`,
});

const state = {
  question: last(z.string()),
  sql: last(z.string().optional()),
  error: last(z.string().nullable().default(null)),
  rows: last(z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))).optional()),
  attempts: reduce(z.number().int(), (total, added) => total + added, 0),
};

function afterRun(s: Readonly<StateOf<typeof state>>): (typeof AFTER_RUN)[number] {
  if (s.error === null) return END;
  return s.attempts < MAX_ATTEMPTS ? "writeSql" : END;
}

export const askData = new Graph({ id: "ask-data", state })
  .node("writeSql", async (s, ctx) => {
    const retry = s.error ? `\nThis query failed:\n${s.sql}\nError: ${s.error}` : "";
    const result = await analyst.generate(s.question + retry, { outputSchema: z.object({ sql: z.string() }), signal: ctx.signal });
    if (result.status !== "completed") throw new Error(result.error?.message ?? result.status);
    return { sql: result.output!.sql, attempts: 1 };
  })
  .node("runSql", async (s) => {
    try {
      return { rows: await query(s.sql!), error: null };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  })
  .start("writeSql")
  .edge("writeSql", "runSql")
  .edge("runSql", afterRun, AFTER_RUN);

const outcome = await askData.run({ question: "How many orders came in last week?" });
```

> [!WARNING]
> A model wrote this SQL. Run it with a database user that can only read, and only the tables it may see.

**Key points**

- **An expected error is data.** `runSql` catches the error and stores it, so the run goes on and the Agent can read it. An error the node throws would end the run as `failed`.
- `error` is `null` when there is none, not `undefined`: a field set to `undefined` is not a write, so the old error would stay.
- Each pass through the loop is a new step, with its own `step.start` and `step.end` events and its own stored step.
- Use your own counter for the normal exit, as `afterRun` does with `MAX_ATTEMPTS`. After it, check `outcome.state.error`: the run completed, but without rows.
- A loop that never ends stops when the run reaches `maxSteps` steps, 25 by default: the outcome is `stopped` with `reason` `"GraphStepLimit"`, as an Agent stops at a limit. Pass `{ maxSteps }` in the options of `run()` or `stream()` to change it. The limit counts every step of the run, including the ones before a resume.

## Parallel

A pull request needs a security check, a test check and a performance check. None of them needs the others' result, so run them at the same time and combine what they find.

An edge to an array of nodes runs them in the same step. An edge from an array, called a fan-in, waits for all of them:

```mermaid
%% Three reviews of a pull request run at the same time; summarize runs once all three have finished.
%% run Problems found
%% step security, tests, performance | diff = "search.ts, +42 -7"; findings = ["The search query is built from user input (search.ts:42).", "No test covers an empty search."] | Fan-out: three reviews start at once and read the same diff. Security and tests each find a problem, performance finds none.
%% step summarize | diff = "search.ts, +42 -7"; findings = ["The search query is built from user input (search.ts:42).", "No test covers an empty search."]; comment = "- The search query is built from user input (search.ts:42).\n- No test covers an empty search." | Fan-in: all three are done, so summarize runs once and sees every finding.
%% end done | diff = "search.ts, +42 -7"; findings = ["The search query is built from user input (search.ts:42).", "No test covers an empty search."]; comment = "- The search query is built from user input (search.ts:42).\n- No test covers an empty search." | Four nodes ran in two steps. You waited for the slowest review, not for all three in a row.
%% run Clean pull request
%% step security, tests, performance | diff = "README.md, +3 -1"; findings = [] | Fan-out: three reviews start at once and read the same diff. None finds a problem.
%% step summarize | diff = "README.md, +3 -1"; findings = []; comment = "No problems found." | Fan-in: summarize runs once, with no findings.
%% end done | diff = "README.md, +3 -1"; findings = []; comment = "No problems found." | Four nodes ran in two steps.
flowchart TD
  start(["start"]) --> security
  start --> tests
  start --> performance
  security --> join(["all finished"])
  tests --> join
  performance --> join
  join --> summarize
  summarize --> done(["end"])
```

```ts
import { Agent } from "@beavory/core";
import { append, END, Graph, last, type NodeContext, type StateOf } from "@beavory/graph";
import { z } from "zod";
import { model } from "./model.js";

const reviewer = new Agent({
  id: "reviewer",
  model,
  instructions: "Review the diff for the one topic you are given. Report only real problems, one sentence each.",
});

const state = {
  diff: last(z.string()),
  findings: append(z.string()),
  comment: last(z.string().optional()),
};

// The three reviews differ only in their topic, so one function makes all three nodes.
const check = (topic: string) => async (s: Readonly<StateOf<typeof state>>, ctx: NodeContext) => {
  const result = await reviewer.generate(`Topic: ${topic}\n\n${s.diff}`, {
    outputSchema: z.object({ findings: z.array(z.string()) }),
    signal: ctx.signal,
  });
  if (result.status !== "completed") throw new Error(result.error?.message ?? result.status);
  return result.output!;
};

export const review = new Graph({ id: "review", state })
  .node("security", check("security"))
  .node("tests", check("missing tests"))
  .node("performance", check("performance"))
  .node("summarize", (s) => ({
    comment: s.findings.length ? s.findings.map((finding) => `- ${finding}`).join("\n") : "No problems found.",
  }))
  .start(["security", "tests", "performance"])
  .edge(["security", "tests", "performance"], "summarize")
  .edge("summarize", END);

const outcome = await review.run({ diff: "…" });
```

**Key points**

- **Fan-out.** `.start([a, b])`, `.edge(x, [a, b])` or a route that returns `[a, b]` runs `a` and `b` in the same step. They read the same snapshot, so neither sees the other's update.
- **Fan-in.** `.edge([a, b], c)` runs `c` once both have finished, however many steps each branch takes. A fan-in needs at least two sources. A run that ends while a fan-in still waits for a source fails with `GraphJoinIncomplete`.
- **Shared fields.** Two nodes that write the same `last()` field in one step fail the run with `GraphStateConflict`. Use `append()` or `reduce()` for fields that parallel nodes share, as `findings` does.
- **Order.** Updates merge in the order the nodes were added, so `findings` has the same order on every run, however fast each check is.
- **One run per step.** If two nodes both lead to the same node, it runs once in the next step.

### Branches of different lengths

An alert says the checkout is failing. To find the cause you need the errors from the logs and the latest deploys. The logs take two steps, load and search, and the deploys only one. The fan-in waits for the longer branch:

```mermaid
%% One branch loads and searches the logs, the other loads the deploys; explain waits for both.
%% run Checkout is failing
%% step loadLogs, loadDeploys | service = "checkout"; logs = ["INFO cart loaded", "ERROR payment timed out after 1s"]; errors = []; deploys = ["v2.31, 12 minutes ago: change payment timeout"] | Fan-out: both start at once. The deploys are ready after this step.
%% step findErrors | service = "checkout"; logs = ["INFO cart loaded", "ERROR payment timed out after 1s"]; errors = ["ERROR payment timed out after 1s"]; deploys = ["v2.31, 12 minutes ago: change payment timeout"] | The log branch needs one more step. The fan-in waits, so explain does not start yet.
%% step explain | service = "checkout"; logs = ["INFO cart loaded", "ERROR payment timed out after 1s"]; errors = ["ERROR payment timed out after 1s"]; deploys = ["v2.31, 12 minutes ago: change payment timeout"]; cause = "Deploy v2.31 lowered the payment timeout to 1 second." | Fan-in: both branches are done. The Agent compares the errors with the deploys.
%% end done | service = "checkout"; logs = ["INFO cart loaded", "ERROR payment timed out after 1s"]; errors = ["ERROR payment timed out after 1s"]; deploys = ["v2.31, 12 minutes ago: change payment timeout"]; cause = "Deploy v2.31 lowered the payment timeout to 1 second." | Four nodes ran in three steps.
flowchart LR
  start(["start"]) --> loadLogs
  start --> loadDeploys
  loadLogs --> findErrors
  findErrors --> join(["both finished"])
  loadDeploys --> join
  join --> explain
  explain --> done(["end"])
```

```ts
import { Agent } from "@beavory/core";
import { append, END, Graph, last } from "@beavory/graph";
import { z } from "zod";
import { model } from "./model.js";
import { loadDeploys, loadLogs } from "./operations.js";

const investigator = new Agent({
  id: "investigator",
  model,
  instructions: "Name the most likely cause of the incident in one sentence, based only on the errors and deploys.",
});

export const incident = new Graph({
  id: "incident",
  state: {
    service: last(z.string()),
    logs: append(z.string()),
    errors: append(z.string()),
    deploys: append(z.string()),
    cause: last(z.string().optional()),
  },
})
  .node("loadLogs", async (s) => ({ logs: await loadLogs(s.service) }))
  .node("findErrors", (s) => ({ errors: s.logs.filter((line) => line.includes("ERROR")) }))
  .node("loadDeploys", async (s) => ({ deploys: await loadDeploys(s.service) }))
  .node("explain", async (s, ctx) => {
    const evidence = JSON.stringify({ errors: s.errors, deploys: s.deploys });
    const result = await investigator.generate(evidence, { outputSchema: z.object({ cause: z.string() }), signal: ctx.signal });
    if (result.status !== "completed") throw new Error(result.error?.message ?? result.status);
    return result.output!;
  })
  .start(["loadLogs", "loadDeploys"])
  .edge("loadLogs", "findErrors")
  .edge(["findErrors", "loadDeploys"], "explain")
  .edge("explain", END);

const outcome = await incident.run({ service: "checkout" });
```

`.edge(["findErrors", "loadDeploys"], "explain")` is one fan-in with two sources. Two separate edges, `.edge("findErrors", "explain")` and `.edge("loadDeploys", "explain")`, would not wait: `explain` would run once without the errors and again with them, and pay for two model calls.

## Agents in a graph

A graph fixes the order of the work. Inside a step, an Agent can still decide how to do it.

A node is a function, so it can do anything your code can. Choose by what the step needs.

**Plain TypeScript nodes** do the work that has one right answer: load a record, validate data, call an API, save a result. They are fast, free and easy to test. This node saves the summary and changes no state:

```ts
// src/nodes/save.ts
import { mkdir, writeFile } from "node:fs/promises";
import type { State } from "../state.js";

const REPORTS_DIR = "reports";

export async function save(state: Readonly<State>): Promise<void> {
  await mkdir(REPORTS_DIR, { recursive: true });
  await writeFile(`${REPORTS_DIR}/${state.topic}.md`, state.summary ?? "");
}
```

**Agent nodes** do the work that needs a model: research, writing, judging. Define the Agent once, outside the node, and call it with `generate()` or `stream()` as `research` and `analyze` do. Things to know:

- **Pass `ctx.signal`.** Then a cancelled run, or a failure in another node of the same step, also stops the model call. The run also records what the Agent did, without more code: read it live from [`node.agent` events](streaming.md#watch-the-agents), or later with `store.agents(graphId, runId)`. An Agent called without `ctx.signal`, or with a signal of your own made from it (`AbortSignal.any`), is not recorded, and neither is an Agent that a tool calls. An Agent with a Controller keeps its own records, so the run holds only a link to them. A process that crashes in a step loses that step's records; the step runs again on recover.
- **Read the answer from `result.text`.** Store the text or a decision in state, not the whole result: state is merged, stored and sent to clients.
- **Failures.** Neither `generate()` nor `stream()` throws for a failed model call: `generate()` resolves with `status: "failed"` and `error` set, and `stream()` ends with a `stream.end` event whose `error` is set. Check it, as `analyze` and `research` do, and throw, so the graph turns it into `GraphNodeFailed`; otherwise a failed call looks like an empty answer.
- **Status.** An execution that ends early has `result.status` `"stopped"` (a limit ended it) or `"suspended"` (a tool is waiting for an answer). The graph cannot answer an Agent's tool interruption. Check the status and throw, or route on it. For an approval step, use a [graph interruption](suspend-and-resume.md#wait-for-a-person) instead of a tool that waits.
- **No memory between calls.** Each call is a new execution. Put everything the Agent needs into the prompt from state, as `research` does with the notes it already has.

A good split is to let the Agent produce text and a plain node or route make the decision: `analyze` turns the answer into `ready`, and `afterAnalyze` reads `ready`.

## Choose a pattern

Most workflows can be built in several ways. These tables help you pick the simple one.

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
| Progress you can store and list | Threads, with a Controller and storage | Runs and steps, with a `storage` |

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
