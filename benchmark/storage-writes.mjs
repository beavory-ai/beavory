import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import { Agent, Controller, stream } from "@beavory/core";
import { createLibsqlBackend } from "@beavory/libsql";
import Database from "libsql";
import { ANSWER, INPUT, INSTRUCTIONS, addTool, fixedModel, median } from "./fixed-model.mjs";

/** Ignored by Git. Emptied before a run and not after it: on Windows the driver holds the files until the process ends. */
const DIRECTORY = join(import.meta.dirname, "results", "storage-writes");
const TURNS = 30;
/** Turns before this one are left out of the median time. */
const FIRST_TIMED_TURN = 6;
const EARLY_TURN = 2;
/** `commits` is the number packages/core/test/engine/commit-points.test.ts pins. */
const CASES = [{ name: "plain", tools: 0, commits: 4 }, { name: "tool", tools: 1, commits: 9 }];
const JOURNALS = {
  default: [],
  wal: ["PRAGMA journal_mode=WAL"],
  "wal-normal": ["PRAGMA journal_mode=WAL", "PRAGMA synchronous=NORMAL"],
};
/** Taking the lease, and releasing that of the previous turn, which happens after the Session is idle. */
const LEASE_TRANSACTIONS = 2;
const WRITE = /^\s*(?:INSERT|REPLACE|UPDATE|DELETE)\b/i;

const sizeOf = value => typeof value === "string" ? Buffer.byteLength(value) : value == null ? 0 : value.byteLength ?? 8;

/** The database a backend needs, counting what it writes. Read transactions do not count. */
function counted(database) {
  const counts = { transactions: 0, rows: 0, bytes: 0 };
  let open = false, wrote = false;
  return {
    counts,
    database: {
      exec(sql) {
        const result = database.exec(sql);
        if (/^\s*BEGIN/i.test(sql)) { open = true; wrote = false; }
        else if (/^\s*(?:COMMIT|ROLLBACK)/i.test(sql)) {
          if (wrote && /^\s*COMMIT/i.test(sql)) counts.transactions++;
          open = false;
        }
        return result;
      },
      prepare(sql) {
        const statement = database.prepare(sql);
        if (!WRITE.test(sql)) return statement;
        return {
          run(...values) {
            const result = statement.run(...values);
            counts.rows += result.changes;
            counts.bytes += values.reduce((total, value) => total + sizeOf(value), 0);
            if (open) wrote = true; else counts.transactions++;
            return result;
          },
        };
      },
    },
  };
}

async function run({ name, tools, commits }, journal) {
  const native = new Database(join(DIRECTORY, name + "-" + journal + ".db"));
  let backend, controller, toolRuns = 0, stored = 0;
  try {
    for (const pragma of JOURNALS[journal]) native.exec(pragma);
    const { counts, database } = counted(native);
    backend = await createLibsqlBackend({ database });
    const commit = backend.commits.commit.bind(backend.commits);
    backend.commits.commit = async (batch, lease) => { stored++; return commit(batch, lease); };
    const agent = new Agent({
      id: "benchmark-" + name + "-" + journal, model: fixedModel({ tool: tools > 0 }), instructions: INSTRUCTIONS,
      ...(tools ? { tools: { add: addTool(() => { toolRuns++; }) } } : {}),
    });
    controller = new Controller({ id: "benchmark", agent, plugins: [{ id: "storage", setup(context) { context.storage.register(backend); } }] });
    await controller.initialize();
    const session = await controller.createSession();
    await session.thread.create();
    let ended;
    session.subscribe(event => {
      if (event.type === stream.end) ended.resolve(event.payload);
      else if (event.type === stream.error) ended.reject(new Error(JSON.stringify(event.payload.error)));
    });
    const turns = [], times = [];
    for (let turn = 1; turn <= TURNS; turn++) {
      Object.assign(counts, { transactions: 0, rows: 0, bytes: 0 });
      stored = 0;
      ended = Promise.withResolvers();
      const started = performance.now();
      await session.followUp(INPUT);
      const outcome = await ended.promise;
      while (!session.isIdle()) await setImmediate();
      times.push(performance.now() - started);
      assert.equal(outcome.status, "completed", JSON.stringify(outcome.error));
      assert.equal(outcome.messages.at(-1).content[0].text, ANSWER);
      assert.equal(stored, commits);
      if (turn > 1) assert.equal(counts.transactions, commits + LEASE_TRANSACTIONS);
      turns.push({ turn, commits: stored, ...counts });
    }
    assert.equal(toolRuns, tools * TURNS);
    const timed = times.slice(FIRST_TIMED_TURN - 1);
    return { name, journal, early: turns[EARLY_TURN - 1], late: turns.at(-1), medianMs: Number(median(timed).toFixed(1)) };
  } finally {
    await controller?.dispose();
    await backend?.close();
    native.close();
  }
}

await rm(DIRECTORY, { recursive: true, force: true });
await mkdir(DIRECTORY, { recursive: true });
const results = [];
for (const configuration of CASES)
  for (const journal of Object.keys(JOURNALS)) results.push(await run(configuration, journal));
console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, turns: TURNS, results }, null, 2));
