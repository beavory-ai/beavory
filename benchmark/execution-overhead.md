# Execution overhead

What a call costs in Beavory itself, outside the model and the tools, before and
after three changes of December 2026:

- a standalone Agent stores nothing until it suspends, and after that only signals
  sent while it waits, each answer and the end;
- a commit is one transaction and carries only the change, not the history;
- a turn commits only where a recovery needs it: 4 commits for a plain turn
  (before: 6), 9 for a turn with one tool (before: 17).

"Before" is commit `8c479ea`, "after" is `338c4d6`. A later change, to the work for
each streamed delta, has its own section:
[Streamed deltas](#streamed-deltas-a-later-change).

## Conditions

- Windows 11, Intel i7-12650H, 8 GB RAM with 1.7-2.3 GB free, on AC power, CPU
  load 1-6% before each run, Node 24.22.2.
- Model and tool answer at once, from memory. Real calls wait for the network,
  so these numbers are the framework's share, not what a user waits for.
- One process at a time, three interleaved runs. Tables show the median of the
  three medians and, in brackets, the lowest and the highest.
- Processes ran on the performance cores only, with high priority. An earlier
  set without this was discarded for the timings: Windows moved a process to
  the efficiency cores in the middle of a run and its times doubled. Counts were
  the same in both sets.
- Versions: `@mastra/core` 1.91.0, `@mastra/memory` 1.45.0, `@mastra/libsql`
  1.35.1; `langchain` 1.6.13, `@langchain/langgraph` 1.8.1,
  `@langchain/langgraph-checkpoint-sqlite` 1.1.1.

The scripts in this folder run Beavory only. The other frameworks ran in a
separate harness that is not part of the repository, with the same scripted
answers, tool and input.

## Standalone call, no storage

Microseconds per call, 2,000 sequential calls after 300 warmups.

| Case | Beavory before | Beavory after | Estimate | Mastra | LangChain |
| --- | ---: | ---: | ---: | ---: | ---: |
| plain answer | 3021 [2900-3244] | 866 [864-882] | 726 | 1142 [1106-1274] | 393 [383-397] |
| one tool call | 8148 [7895-8169] | 1613 [1599-1643] | 1459-1480 | 2039 [2028-2070] | 880 [878-941] |
| 100 deltas | 4895 [4841-4913] | 1918 [1888-1977] | 1805 | 1547 [1511-1715] | 1143 [1139-1155] |

The first two cases are 9-19% slower than the estimate. The estimate came from a
prototype that skipped every commit and could not suspend; the real code can. The
design has no estimate for 100 deltas; 1805 is the better of two prototype runs,
and the other (4091) ran while the machine was slow.

In this set LangChain is faster in all three cases, Mastra in the streaming case. Beavory
still builds and validates its messages and its turn and tool records during the
call, because a standalone run can suspend for an approval and be resumed.

Peak memory hardly changed: 181-187 MB before, 181-183 MB after.

## Streamed deltas, a later change

For every delta Beavory sends `text.delta` and `state.changed`. It built the context
for hook handlers and looked for handlers twice, also when there were none, and
walked the whole state again to prove it was still valid JSON. It now skips the
first without a handler and checks only what the delta changed. The events are the same.

Measured on 2026-12-25 with the commit before the change (`9921fea`) and the one
after it (`dc78a3b`), in one session: same machine and Node, AC power, performance
cores and high priority as above, 1.3 GB RAM free, three interleaved runs.
Microseconds per call, `standalone.mjs`:

| Case | Before | After |
| --- | ---: | ---: |
| plain answer | 837 [833-852] | 769 [769-792] |
| one tool call | 1605 [1551-1610] | 1461 [1455-1503] |
| 100 deltas | 1915 [1901-1923] | 1355 [1347-1401] |

The other frameworks ran again in the same session, only for 100 deltas and in the
separate harness. Its Beavory script is not `standalone.mjs`, so compare the numbers of
this table with each other only:

| 100 deltas | Beavory after | Mastra | LangChain |
| --- | ---: | ---: | ---: |
| separate harness | 1469 [1423-1556] | 1693 [1626-1704] | 1192 [1178-1198] |

- Beavory is now faster than Mastra here and still slower than LangChain.
- With a handler for `text.delta` or `state.changed` (`@beavory/server` has one for
  `state.changed`) that event's dispatch stays, so less is saved. We did not measure
  how much.
- Updating the state for one delta, measured alone, went from 3.0 to 2.1 us in an empty
  conversation and from 16.4 to 9.3 us after 200 messages. It still grows with the
  conversation, because every state holds its own frozen list of messages.
- `storage-writes.mjs` before and after: the same commits, transactions and rows, and
  bytes that differ by less than 0.1%, which is the digits of the stored durations.

## Conversation in a SQLite file

One conversation of 30 turns, each project with its own store: Beavory Session
with `@beavory/libsql`, LangGraph `SqliteSaver`, Mastra `Memory` with
`LibSQLStore` and the full history. Milliseconds are the median of turns 6-30.
Counts are those of turn 30; bytes are the bound SQL parameters.

| Turn | | ms, default | ms, WAL + NORMAL | Write transactions | Rows | Bytes | Database after 30 turns |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| plain | Beavory before | 52.2 [50.7-176.0] | 18.7 [18.6-19.3] | 14 | 51 | 91,261 | 1,332 KB |
| | Beavory after | 22.4 [21.9-91.0] | 7.2 [6.9-7.4] | 6 | 31 | 19,679 | 1,120 KB |
| | LangGraph | 2.8 [2.7-2.9] | 2.9 [2.8-2.9] | 5 | 6 | 49,188 | 868 KB |
| | Mastra | 7.4 [6.9-8.2] | 7.4 [7.1-7.7] | 2 | 3 | 564 | 584 KB |
| one tool | Beavory before | 162.9 [156.3-170.4] | 72.7 [67.4-198.7] | 36 | 133 | 422,053 | 2,980 KB |
| | Beavory after | 47.4 [44.8-269.1] | 15.0 [14.9-15.2] | 11 | 69 | 47,364 | 2,184 KB |
| | LangGraph | 7.0 [6.8-7.0] | 7.2 [7.0-7.3] | 9 | 12 | 185,963 | 2,992 KB |
| | Mastra | 10.0 [10.0-11.3] | 10.3 [10.1-10.5] | 2 | 3 | 819 | 592 KB |

- The estimate for a turn with one tool was about 55 ms by default and 22 ms with
  WAL. The result is better: 47 ms and 15 ms. The baseline in the design was 168
  and 76 ms; it measured 163 and 73 ms again here.
- **Beavory is slower than LangGraph with both settings.** With WAL a plain turn takes
  7.2 against 2.9 ms (2.5 times) and a turn with one tool 15.0 against 7.2 ms (2.1
  times). By default it is 22.4 against 2.8 ms and 47.4 against 7.0 ms (7 to 8
  times). It is slower than Mastra too (one tool: 1.5 times with WAL, 4.7 times by
  default), except for a plain turn with WAL, where they are about equal.
- **The WAL column is the closer comparison.** `SqliteSaver` and `LibSQLStore` switch
  the file to WAL themselves, which is why their two columns are the same. Beavory
  leaves the journal mode to you, and SQLite's default waits for the disk more
  often. See the
  [libSQL README](../plugins/database/libsql/README.md#write-ahead-logging-wal).
- In the WAL column Beavory and LangGraph run with `synchronous=NORMAL`: a power cut
  can lose the last commits, a crash of the process cannot. Mastra's connection read
  `synchronous=FULL` after its runs, because our harness passes its own client to
  count writes. A `LibSQLStore` opened from a `url` sets NORMAL itself; we did not
  measure that.
- The high ends of the brackets (91, 176, 199 and 269 ms) are 3 to 6 times the
  median. Three are with the default journal, one (199 ms, before the change) is with
  WAL and NORMAL, so that setting is not free of it. We did not look for the cause.
- `storage-writes.mjs` ran 10 times: 3 on the performance cores and 7 without that. A
  turn with one tool took, in ms:

  | | Performance cores only | Any core |
  | --- | --- | --- |
  | default | 45.5, 45.7, 50.7 | 46.0, 47.0, 47.9, 49.8, 202, 213, 280 |
  | WAL | 18.8, 19.1, 19.8 | 19.0, 19.5, 20.2, 21.5, 21.6, 81.0, 83.1 |
  | WAL and NORMAL | 13.0, 13.6, 14.3 | 13.5, 13.6, 13.9, 14.1, 22.4, 22.9, 26.5 |

- Beavory's bytes per turn no longer grow with the conversation: 47,315 at turn 2
  and 47,364 at turn 30 (before: 145,582 and 422,053). LangGraph writes 14,326
  at turn 2 and 185,963 at turn 30, because each checkpoint holds the whole
  state.
- Beavory's transactions are its commits plus two: taking and releasing the lease
  that keeps a second process from running the same Thread. A turn longer than 10
  seconds adds one for each renewal of the lease.

The same turns with each project's in-memory store, in ms:

| Turn | Beavory before | Beavory after | LangGraph | Mastra |
| --- | ---: | ---: | ---: | ---: |
| plain | 6.1 [6.1-6.5] | 2.4 [2.2-2.5] | 2.4 [2.2-2.4] | 4.6 [4.5-4.7] |
| one tool | 23.4 [23.1-23.9] | 5.2 [5.0-5.3] | 5.9 [5.9-6.3] | 8.1 [8.0-8.2] |

In memory Beavory takes about as long as LangGraph, so most of the difference on
SQLite comes from the storage side. We did not measure how much of it is
transactions, rows, reads or waiting.

## What the cost pays for

The stores do not keep the same things, so the times are not a ranking. The table
was checked with a run that ended the process at the given point and continued
in a new process, on SQLite with each project's defaults.

| Process lost | Beavory | LangGraph | Mastra (regular Agent with Memory) |
| --- | --- | --- | --- |
| Inside a tool, after its effect | The reply and the tool's `running` record are stored. `recover` runs the tool again only if its `recovery` answers `safeToRetry`; without a `recovery` the run ends `cancelled` with `ToolOutcomeUnknown` | The reply is stored. Continuing runs the tool again | No message of the turn is stored, not even the user's |
| Inside the model call after the tool | The result is stored. The tool does not run again; the model is asked again if a `model.recover` hook allows it | The result is stored. The tool does not run again; the model is asked again | No message of the turn is stored |

- **Beavory** writes before a model call and before a tool runs, not only after,
  so a recovery knows what may have happened. It waits for each of these commits,
  and each is atomic. This is why it writes more transactions than the others.
- **LangGraph** stores a checkpoint after each graph step, and the result of each
  finished task. Its default `durability: "async"` saves a checkpoint while the
  next step already runs; `"sync"` waits, `"exit"` saves only at the end. We
  measured the default.
- **Mastra**'s regular Agent stores the messages at the end of the run
  (`savePerStep` is `false` by default). Its durable agents (beta) store
  snapshots during a run and were not measured. Their documentation says that
  recovery is off by default, and that a tool call whose result is not in the
  snapshot runs again.

Not measured: PostgreSQL and MongoDB, where every statement is also a network
round trip, and several processes on one database.

## Run

```powershell
pnpm build
node --expose-gc benchmark/standalone.mjs
node benchmark/storage-writes.mjs
```

`standalone.mjs` takes case names (`plain`, `tool`, `stream`); use one per
process to compare timings. It fails if a call stores a checkpoint.
`storage-writes.mjs` prints commits, write transactions, rows and bytes of an
early and a late turn, with SQLite's default journal, with WAL and with WAL and
`synchronous=NORMAL`. It fails if a turn makes more or fewer than 4 or 9 commits, or if a commit takes
more than one transaction.
The counts are the result; times depend on the disk. The scripts and the
comparison use different prompts, so their bytes differ slightly.
