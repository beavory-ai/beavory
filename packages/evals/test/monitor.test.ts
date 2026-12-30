import { Agent, BeavoryError, Controller, createTool, defineInterruption, tool as toolHooks, type Plugin, type Tool } from "@beavory/core";
import { MockModel, type MockModelScript } from "@beavory/core/testing";
import { CodeModePlugin } from "@beavory/code-mode";
import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { defineScorer, Evals, judge, type EvalsOptions, type Scorer, type ScorerInput } from "../src/index.js";
import { MemoryEvalStore } from "../src/memory-store.js";
import { trialAgent } from "../src/run-case.js";
import { EVAL_LEASE_MS } from "../src/store-state.js";

let ids = 0;
const code = (value: string) => expect.objectContaining({ code: value });
const hello = (count: number) => Array.from({ length: count }, (): MockModelScript => ({ text: "Hello" }));
const approve = defineInterruption({ id: "approve", version: 1, responseSchema: z.boolean(), resolve: (yes) => (yes ? { decision: "allow" as const } : { decision: "deny" as const, reason: "No" }) });
const asking: Plugin = {
  id: "guard", setup: (setup) => {
    setup.interruptions.register(approve);
    setup.hook(toolHooks.before, ({ payload }, context) => (Number(payload.arguments.order) > 100 ? context.suspend(approve) : { decision: "allow" }));
  },
};
const HOUR = 3_600_000;
/** Before every run of a test. */
const PAST = new Date(Date.now() - HOUR).toISOString();

/** An Agent with storage, and Evals whose scorer "polite" counts what it scores. */
async function setup(scripts: MockModelScript[], { scorers = [], plugins = [asking], more = {}, store: given, ...options }: Partial<EvalsOptions> & { store?: MemoryEvalStore; scorers?: Scorer[]; plugins?: Plugin[]; more?: object } = {}) {
  const execute = vi.fn(({ order }: { order: number }) => ({ refunded: order })), model = new MockModel(scripts);
  const refund = createTool({ name: "refund", description: "Refund", inputSchema: z.object({ order: z.number() }), execute }) as unknown as Tool;
  const agent = new Agent({ id: `live-${++ids}`, model, tools: { refund }, ...more }) as Agent<any, any, any>;
  const controller = new Controller({ id: `live-desk-${ids}`, agent, plugins });
  await controller.initialize();
  const seen: ScorerInput[] = [];
  const polite = defineScorer({ id: "polite", min: 0.5, score: (input) => { seen.push(input); return 1; } });
  const store = given ?? new MemoryEvalStore();
  const evals = new Evals({ storage: { evals: async () => store }, agents: [agent], scorers: [polite, ...scorers], ...options });
  const run = (more: object = {}) => evals.monitor.run({ agentId: agent.id, scorers: ["polite"], since: PAST, ...more });
  const scores = async (query: object = {}) => (await evals.monitor.scores({ agentId: agent.id, ...query })).items;
  return { agent, controller, evals, execute, model, polite, run, scores, seen, store };
}
afterEach(() => { vi.useRealTimers(); });

it("scores what real runs answered, once, and runs nothing again", async () => {
  const { agent, controller, model, execute, run, scores, seen } = await setup([{ toolCalls: [{ name: "refund", input: { order: 7 } }] }, { text: "Refunded" }, { text: "Bye" }], {
    more: { contextSchema: z.object({ user: z.string() }) },
  });
  const session = await controller.createSession({ scope: { user: "u" } });
  await session.thread.create();
  await session.followUp("Refund order 7", { context: { user: "u" } });
  await vi.waitFor(() => expect(session.isIdle()).toBe(true));
  const messages = session.state.get().messages.slice(1);
  await session.followUp("Bye", { context: { user: "v" } });
  await vi.waitFor(() => expect(session.isIdle()).toBe(true));
  const first = (await controller.listStreams()).items[1]!;
  expect(await run({ concurrency: 1 })).toEqual({ scored: 2, errors: 0, remaining: 0 });
  expect(seen[0]).toMatchObject({
    input: [{ role: "user" }], context: { user: "u" }, text: "Refunded", output: null, expected: {}, metadata: null, usage: first.directUsage,
    tools: [{ toolName: "refund", arguments: { order: 7 }, status: "succeeded", output: { refunded: 7 }, error: null, real: true }],
  });
  expect(seen[0]!.messages).toEqual(messages);
  expect(seen[0]!.durationMs).toBe(first.durationMs);
  expect(seen[1]).toMatchObject({ text: "Bye", context: { user: "v" }, tools: [] });
  expect(seen[1]!.input).toHaveLength(5);
  const stored = await scores();
  expect(stored).toHaveLength(2);
  expect(stored[1]).toMatchObject({
    agentId: agent.id, streamId: first.id, threadId: first.threadId, scope: { user: "u" }, scorer: "polite", score: 1, passed: true, reason: null, error: null, ranAt: first.startedAt,
  });
  expect(await run()).toEqual({ scored: 0, errors: 0, remaining: 0 });
  expect(seen).toHaveLength(2);
  expect(model.calls).toHaveLength(3);
  expect(execute).toHaveBeenCalledTimes(1);
});

it("starts with the runs from the first pass on, unless `since` says otherwise", async () => {
  const { agent, run, scores } = await setup(hello(2));
  await agent.generate("Old");
  await new Promise((done) => setTimeout(done, 5));
  expect(await run({ since: undefined })).toEqual({ scored: 0, errors: 0, remaining: 0 });
  const { streamId } = await agent.generate("New");
  expect(await run()).toMatchObject({ scored: 1 });
  expect((await scores()).map((score) => score.streamId)).toEqual([streamId]);
});

it("scores a run that ends after a later one, also when it waited for a person", async () => {
  const { agent, run, seen } = await setup([{ toolCalls: [{ name: "refund", input: { order: 200 } }] }, { text: "Later" }, { text: "Refunded" }]);
  const waiting = await agent.generate("Refund order 200");
  expect(waiting.status).toBe("suspended");
  await agent.generate("Hi");
  expect(await run()).toEqual({ scored: 1, errors: 0, remaining: 0 });
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * HOUR });
  expect(await run()).toMatchObject({ scored: 0 });
  vi.useRealTimers();
  await agent.generate({ resume: { interrupt: waiting.interrupt!, value: true } });
  expect(await run()).toMatchObject({ scored: 1 });
  expect(seen.map(({ text }) => text)).toEqual(["Later", "Refunded"]);
  expect(seen[1]!.tools).toMatchObject([{ toolName: "refund", status: "succeeded" }]);
});

it("leaves out failed and cancelled runs, and runs of a deleted Thread", async () => {
  const { agent, controller, run } = await setup([{ error: new Error("busy") }, { text: "Gone" }, { gate: new Promise(() => { }) }]);
  await agent.generate("One").catch(() => { });
  const session = await controller.createSession();
  await session.thread.create();
  await session.followUp("Two");
  await vi.waitFor(() => expect(session.isIdle()).toBe(true));
  await session.thread.delete();
  const stop = new AbortController(), cancelled = agent.generate("Three", { signal: stop.signal }).catch(() => { });
  await vi.waitFor(async () => expect((await controller.listStreams({ status: "running" })).items).toHaveLength(1));
  stop.abort();
  await cancelled;
  expect(await run()).toEqual({ scored: 0, errors: 0, remaining: 0 });
});

it("takes the same share of the runs each time and at most `limit` a pass, the oldest first", async () => {
  const { agent, run, scores, seen } = await setup(hello(40));
  for (let i = 0; i < 40; i++) await agent.generate(`Case ${i}`);
  expect(await run({ sample: 0 })).toEqual({ scored: 0, errors: 0, remaining: 0 });
  const { scored, remaining } = await run({ sample: 0.5, limit: 3 });
  expect(scored).toBe(3);
  expect(remaining).toBeGreaterThan(3);
  expect(remaining).toBeLessThan(34);
  let left = remaining!;
  while (left) ({ remaining: left } = await run({ sample: 0.5, limit: 10 }) as { remaining: number });
  expect(seen).toHaveLength(3 + remaining!);
  const questions = seen.map(({ input }) => JSON.stringify(input));
  expect(new Set(questions).size).toBe(questions.length);
  expect((await scores({ limit: 100 })).length).toBe(questions.length);
});

it("tries a scorer that breaks in three passes and then stores its error, without the others again", async () => {
  let broken = true;
  const flaky = defineScorer({ id: "flaky", score: () => { if (broken) throw new Error("busy"); return true; } });
  const { agent, run, scores, seen } = await setup(hello(2), { scorers: [flaky] });
  const all = { scorers: ["polite", "flaky"] };
  await agent.generate("One");
  expect(await run(all)).toEqual({ scored: 0, errors: 1, remaining: 1 });
  broken = false;
  expect(await run(all)).toEqual({ scored: 1, errors: 0, remaining: 0 });
  expect((await scores()).map(({ scorer, passed }) => [scorer, passed]).sort()).toEqual([["flaky", true], ["polite", true]]);
  broken = true;
  const { streamId } = await agent.generate("Two");
  for (const remaining of [1, 1, 0]) expect(await run(all)).toEqual({ scored: 0, errors: 1, remaining });
  expect(await run(all)).toEqual({ scored: 0, errors: 0, remaining: 0 });
  expect(await scores({ streamId, scorer: "flaky" })).toMatchObject([{ score: null, passed: null, error: { message: "busy" } }]);
  expect(seen).toHaveLength(2);
});

it("keeps a score's error when its reason cannot be stored", async () => {
  const nul = defineScorer({ id: "nul", score: () => ({ score: 1, reason: "a\u0000b" }) });
  const { agent, run, scores } = await setup(hello(1), { scorers: [nul] });
  await agent.generate("One");
  for (let pass = 0; pass < 3; pass++) expect(await run({ scorers: ["nul", "polite"] })).toMatchObject({ errors: 1 });
  expect((await scores()).map(({ scorer, error }) => [scorer, error?.code]).sort()).toEqual([["nul", "InvalidData"], ["polite", undefined]]);
});

it("stores a judge's reason and tokens, and nothing for a scorer that does not apply", async () => {
  const model = new MockModel([{ text: JSON.stringify({ reason: "Curt", score: 0.2 }) }]);
  const none = defineScorer({ id: "none", score: () => null });
  const { agent, run, scores } = await setup(hello(1), { scorers: [judge({ id: "kind", model, criteria: "Is kind", min: 0.5 }), none] });
  await agent.generate("One");
  expect(await run({ scorers: ["kind", "none"] })).toMatchObject({ scored: 1 });
  expect(await scores()).toMatchObject([{ scorer: "kind", score: 0.2, passed: false, reason: "Curt", usage: { metrics: { inputTokens: { totalAttempts: 1 } } } }]);
  expect(await scores({ passed: true })).toEqual([]);
});

it("goes on after a crash without scoring anything twice", async () => {
  const store = new MemoryEvalStore(), { agent, run, scores, seen } = await setup(hello(3), { store });
  for (const text of ["One", "Two", "Three"]) await agent.generate(text);
  const save = store.saveRunScores.bind(store);
  // The process dies: after the second save nothing it writes arrives any more.
  let saved = 0;
  const dead = () => { throw new Error("Killed"); };
  vi.spyOn(store, "saveRunScores").mockImplementation(async (rows) => (++saved > 2 ? dead() : save(rows)));
  vi.spyOn(store, "finishMonitor").mockImplementation(async () => dead());
  await expect(run({ concurrency: 1 })).rejects.toThrow("Killed");
  vi.restoreAllMocks();
  expect(await run()).toEqual({ scored: 0, errors: 0, remaining: null });
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + EVAL_LEASE_MS + 1 });
  expect(await run()).toEqual({ scored: 1, errors: 0, remaining: 0 });
  expect(await scores()).toHaveLength(3);
  // Two before the crash, the one that was lost, and it again.
  expect(seen).toHaveLength(4);
});

it("lets one of two passes at once do the work", async () => {
  const { agent, evals, run, seen, store, polite } = await setup(hello(5));
  for (let i = 0; i < 5; i++) await agent.generate("Hi");
  const other = new Evals({ storage: { evals: async () => store }, agents: [agent], scorers: [polite] });
  const passes = await Promise.all([run(), other.monitor.run({ agentId: agent.id, scorers: ["polite"], since: PAST })]);
  expect(passes).toEqual(expect.arrayContaining([{ scored: 5, errors: 0, remaining: 0 }, { scored: 0, errors: 0, remaining: null }]));
  expect(seen).toHaveLength(5);
  await evals.close();
});

it("stops when closed or aborted and leaves the rest to the next pass", async () => {
  let started = 0;
  const slow = defineScorer({ id: "slow", score: () => (++started === 2 ? new Promise<number>(() => { }) : 1) });
  const { agent, evals, run, scores, store } = await setup(hello(3), { scorers: [slow] });
  for (const text of ["One", "Two", "Three"]) await agent.generate(text);
  const stop = new AbortController(), pass = run({ scorers: ["slow"], concurrency: 1, signal: stop.signal });
  await vi.waitFor(() => expect(started).toBe(2));
  stop.abort(new Error("Enough"));
  await expect(pass).rejects.toThrow("Enough");
  expect(await scores()).toHaveLength(1);
  started = 1;
  const closed = run({ scorers: ["slow"], concurrency: 1 });
  await vi.waitFor(() => expect(started).toBe(2));
  await Promise.all([expect(closed).rejects.toEqual(code("Disposed")), evals.close()]);
  await expect(run()).rejects.toEqual(code("Disposed"));
  const later = new Evals({ storage: { evals: async () => store }, agents: [agent], scorers: [slow] });
  expect(await later.monitor.run({ agentId: agent.id, scorers: ["slow"] })).toEqual({ scored: 2, errors: 0, remaining: 0 });
});

it("keeps a position per scope", async () => {
  const { agent, run, scores } = await setup(hello(3));
  for (const user of ["a", "b"]) await agent.generate("Hi", { scope: { user } });
  expect(await run({ scope: { user: "a" } })).toMatchObject({ scored: 1 });
  expect(await scores({ scope: { user: "b" } })).toEqual([]);
  // The whole agent has a position of its own; what is scored stays.
  expect(await run()).toMatchObject({ scored: 1 });
  expect(await scores()).toHaveLength(2);
});

it("reads and writes for the new runs only", async () => {
  const store = new MemoryEvalStore(), { agent, run } = await setup(hello(310), { store });
  for (let i = 0; i < 300; i++) await agent.generate("Hi");
  while ((await run({ limit: 1000 })).remaining);
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + HOUR });
  await run();
  for (let i = 0; i < 10; i++) await agent.generate("Hi");
  const spies = (["claimMonitor", "finishMonitor", "saveRunScores", "listRunScores"] as const).map((name) => vi.spyOn(store, name));
  expect(await run()).toMatchObject({ scored: 10 });
  expect(spies.map(({ mock }) => mock.calls.length)).toEqual([1, 1, 10, 10]);
  vi.restoreAllMocks();
});

it("shows what a Code Mode script called", async () => {
  const shop = createTool({ name: "look_up", description: "Look up", inputSchema: z.object({ order: z.number() }), execute: ({ order }) => ({ order, paid: true }) });
  const { agent, run, seen } = await setup([{ toolCalls: [{ name: "codemode", input: { code: "return await shop.look_up({ order: 1 });" } }] }, { text: "Paid" }], {
    plugins: [new CodeModePlugin({ tools: { shop: [shop as unknown as Tool] }, requireApproval: ["shop.look_up"] })], more: { tools: {} },
  });
  const { interrupt } = await agent.generate("Is order 1 paid?");
  await agent.generate({ resume: { interrupt: interrupt!, value: { approved: true } } });
  expect(await run()).toMatchObject({ scored: 1 });
  expect(seen[0]!.tools.map(({ toolName, output }) => [toolName, output])).toContainEqual(["shop.look_up", { order: 1, paid: true }]);
});

it("refuses a pass that cannot work before it changes anything", async () => {
  const { agent, run, store } = await setup([]);
  const claim = vi.spyOn(store, "claimMonitor");
  for (const wrong of [{ scorers: [] }, { scorers: ["nobody"] }, { scorers: ["polite", "polite"] }, { sample: 1.1 }, { sample: Number.NaN }, { limit: 1001 }, { limit: 0 }, { concurrency: 101 }, { since: "yesterday" }, { agentId: "nobody" }])
    await expect(run(wrong), JSON.stringify(wrong)).rejects.toEqual(code("InvalidConfiguration"));
  const alone = new Agent({ id: `alone-${++ids}`, model: new MockModel([]) });
  const evals = new Evals({ storage: { evals: async () => store }, agents: [alone, agent], scorers: [defineScorer({ id: "polite", score: () => 1 })] });
  await expect(evals.monitor.run({ agentId: alone.id, scorers: ["polite"] })).rejects.toEqual(code("InvalidConfiguration"));
  expect(claim).not.toHaveBeenCalled();
});

it("keeps one feedback per run and shows it with the scores", async () => {
  const { agent, evals, run, scores } = await setup(hello(1));
  const { streamId, threadId, startedAt } = await agent.generate("Hi", { scope: { user: "u" } });
  expect(await evals.feedback.create({ streamId, score: 1 }, { scope: { user: "u" } })).toMatchObject({
    agentId: agent.id, streamId, threadId, scope: { user: "u" }, scorer: null, score: 1, passed: true, reason: null, ranAt: startedAt,
  });
  await evals.feedback.create({ streamId, score: 0, comment: "Wrong amount" });
  expect(await scores()).toMatchObject([{ scorer: null, score: 0, passed: false, reason: "Wrong amount" }]);
  expect(await run()).toMatchObject({ scored: 1 });
  expect(await scores({ scorer: null })).toHaveLength(1);
  expect(await scores({ passed: false })).toHaveLength(1);
  const day = startedAt.slice(0, 10);
  expect(await evals.monitor.summary({ agentId: agent.id })).toEqual([
    { day, scorer: null, count: 1, average: 0, failed: 1, errors: 0 }, { day, scorer: "polite", count: 1, average: 1, failed: 0, errors: 0 },
  ]);
  expect(await evals.monitor.summary({ agentId: agent.id, since: new Date(Date.now() + HOUR).toISOString() })).toEqual([]);
  expect(await evals.monitor.delete({ streamId }, { scope: { user: "v" } })).toBe(false);
  expect(await evals.monitor.delete({ streamId })).toBe(true);
  expect(await evals.monitor.delete({ streamId })).toBe(false);
  expect(await scores()).toEqual([]);
});

it("takes feedback only for a run of its agents in the caller's scope", async () => {
  const { agent, evals } = await setup(hello(1));
  const { streamId } = await agent.generate("Hi", { scope: { user: "u" } });
  const stranger = await setup(hello(1)), other = await stranger.agent.generate("Hi");
  for (const [id, scope] of [[streamId, { user: "v" }], ["nothing", undefined], [other.streamId, undefined]] as const)
    await expect(evals.feedback.create({ streamId: id, score: 1 }, { scope })).rejects.toEqual(code("StreamNotFound"));
  for (const wrong of [{ score: 2 }, { score: -1 }, { score: "1" }, {}, { score: 1, comment: "x".repeat(2001) }, { score: 1, comment: 5 }, { score: 1, comment: "\u0000" }, { score: 1, more: 1 }, { streamId: "", score: 1 }])
    await expect(evals.feedback.create({ streamId, ...wrong } as never), JSON.stringify(wrong)).rejects.toEqual(code("InvalidData"));
});

it("works through a backlog longer than it can note down, the oldest first", async () => {
  const { agent, run, seen } = await setup(hello(1100));
  for (let i = 0; i < 1100; i++) await agent.generate(`Case ${i}`);
  expect(await run({ limit: 1000 })).toEqual({ scored: 1000, errors: 0, remaining: 100 });
  expect(await run({ limit: 1000 })).toEqual({ scored: 100, errors: 0, remaining: 0 });
  expect(new Set(seen.map(({ input }) => JSON.stringify(input))).size).toBe(1100);
  expect(JSON.stringify(seen.slice(1000).map(({ input }) => input))).toContain("Case 1099");
}, 60_000);

it("finds a run that another server stores a little late", async () => {
  const { agent, run, seen } = await setup(hello(2)), trial = trialAgent(agent), runs = trial.runs.bind(trial);
  const { streamId } = await agent.generate("Late");
  await agent.generate("On time");
  const hidden = vi.spyOn(trial, "runs").mockImplementation(async (query) => { const page = await runs(query); return { ...page, items: page.items.filter(({ id }) => id !== streamId) }; });
  expect(await run()).toMatchObject({ scored: 1 });
  hidden.mockRestore();
  expect(await run()).toMatchObject({ scored: 1 });
  expect(seen).toHaveLength(2);
});

it("gives up the oldest of too many runs that never end", async () => {
  const { agent, run, store } = await setup([]), at = Date.parse(PAST) - HOUR;
  const { id, version } = (await store.claimMonitor({ agentId: agent.id, scope: {}, since: PAST }))!;
  await store.finishMonitor(id, version, { scannedTo: PAST, recent: [], pending: Array.from({ length: 1003 }, (_, n) => ({ id: `r${n}`, at: new Date(at + n).toISOString(), tries: 0, scorers: null, waitsFor: n === 1002 ? "recovery" as const : "end" as const })) });
  vi.spyOn(trialAgent(agent), "run").mockImplementation(async (id) => ({ status: id === "r1002" ? "failed" : "suspended" }) as never);
  expect(await run()).toEqual({ scored: 0, errors: 3, remaining: 0 });
  const { pending } = (await store.claimMonitor({ agentId: agent.id, scope: {}, since: PAST }))!;
  expect(pending).toHaveLength(1000);
  expect(pending.some(({ id }) => id === "r0" || id === "r1" || id === "r1002")).toBe(false);
});

it("gives the lease up when another pass took it", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  const { agent, run, store, scores } = await setup(hello(1), { scorers: [defineScorer({ id: "stuck", score: () => new Promise<number>(() => { }) })] });
  await agent.generate("Hi");
  const claimed = vi.spyOn(store, "claimMonitor"), pass = run({ scorers: ["stuck"] });
  const lost = expect(pass).rejects.toEqual(code("EvalConflict"));
  await vi.waitFor(() => expect(claimed).toHaveBeenCalled());
  await claimed.mock.results[0]!.value;
  vi.setSystemTime(Date.now() + EVAL_LEASE_MS + 1);
  expect(await store.claimMonitor({ agentId: agent.id, scope: {}, since: PAST })).not.toBeNull();
  vi.advanceTimersByTime(EVAL_LEASE_MS);
  await lost;
  expect(await scores()).toEqual([]);
});

it("says that runs are left until none is, however small the limit", async () => {
  const { agent, run, seen } = await setup(hello(1100));
  for (let i = 0; i < 1060; i++) await agent.generate("Hi");
  let left: number | null = 1;
  for (let pass = 0; left && pass < 40; pass++) ({ remaining: left } = await run({ limit: 100 }));
  expect(seen).toHaveLength(1060);
  for (let i = 0; i < 20; i++) await agent.generate("Hi");
  expect(await run({ limit: 10 })).toMatchObject({ remaining: 10 });
  for (let i = 0; i < 15; i++) await agent.generate("Hi");
  expect(await run({ limit: 10 })).toEqual({ scored: 10, errors: 0, remaining: 15 });
}, 60_000);

it("scores a failed run that is recovered within a day", async () => {
  const { agent, run, scores } = await setup([{ error: new Error("busy") }, { text: "Hello" }]);
  const { threadId, streamId, status } = await agent.generate("Hi");
  expect(status).toBe("failed");
  expect(await run()).toEqual({ scored: 0, errors: 0, remaining: 0 });
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + HOUR });
  expect(await run()).toEqual({ scored: 0, errors: 0, remaining: 0 });
  expect(await agent.generate({ recover: { threadId, streamId } } as never)).toMatchObject({ status: "completed" });
  expect(await run()).toEqual({ scored: 1, errors: 0, remaining: 0 });
  expect(await scores()).toMatchObject([{ streamId }]);
});

it("forgets a failed run after a day", async () => {
  const { agent, run, store } = await setup([{ error: new Error("busy") }]);
  await agent.generate("Hi");
  await run();
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 25 * HOUR });
  expect(await run()).toEqual({ scored: 0, errors: 0, remaining: 0 });
  expect((await store.claimMonitor({ agentId: agent.id, scope: {}, since: PAST }))!.pending).toEqual([]);
});

it("stores nothing about a run whose Thread was deleted while it was scored", async () => {
  let answer!: (score: { score: number; reason: string }) => void;
  const slow = defineScorer({ id: "slow", score: () => new Promise<{ score: number; reason: string }>((resolve) => { answer = resolve; }) });
  const { controller, evals, run, scores } = await setup(hello(1), { scorers: [slow] });
  const session = await controller.createSession();
  await session.thread.create();
  const { streamId } = await session.followUp("Hi");
  await vi.waitFor(() => expect(session.isIdle()).toBe(true));
  const pass = run({ scorers: ["slow"] });
  await vi.waitFor(() => expect(answer).toBeDefined());
  await session.thread.delete();
  expect(await evals.monitor.delete({ streamId })).toBe(false);
  answer({ score: 1, reason: "Quotes the customer" });
  await pass;
  expect(await scores()).toEqual([]);
});

it("reads a conversation once per run, whatever came after it", async () => {
  const reads = async (count: number) => {
    const { controller, run } = await setup(hello(count)), session = await controller.createSession();
    await session.thread.create();
    for (let i = 0; i < count; i++) {
      await session.followUp("Hi");
      await vi.waitFor(() => expect(session.isIdle()).toBe(true));
    }
    const { backend } = controller, { checkpoints } = backend, get = vi.fn((...args: Parameters<typeof checkpoints.get>) => checkpoints.get(...args));
    vi.spyOn(controller, "backend", "get").mockReturnValue({ ...backend, checkpoints: { ...checkpoints, get, page: () => { throw new Error("listed"); } } });
    expect(await run()).toMatchObject({ scored: count });
    expect(get.mock.calls.filter(([, options]) => options?.messages !== false)).toHaveLength(count);
    return get.mock.calls.length / count;
  };
  const short = await reads(10);
  expect(await reads(40)).toBeLessThanOrEqual(short + 0.5);
});

it("counts right when a full pass scored nothing for good", async () => {
  let down = true;
  const flaky = defineScorer({ id: "flaky", score: () => { if (down) throw new Error("down"); return 1; } });
  const { agent, run, store } = await setup(hello(1300), { scorers: [flaky] });
  for (let i = 0; i < 1300; i++) await agent.generate("Hi");
  const finished = vi.spyOn(store, "finishMonitor"), full = { scorers: ["flaky"], limit: 1000 };
  expect(await run(full)).toEqual({ scored: 0, errors: 1000, remaining: 1300 });
  const { remaining } = await run(full);
  expect(remaining).toBeGreaterThanOrEqual(1000);
  expect(remaining).toBeLessThanOrEqual(1300);
  for (const [, , { pending }] of finished.mock.calls) expect(pending.length).toBeLessThanOrEqual(1000);
  down = false;
  expect(await run(full)).toEqual({ scored: 1000, errors: 0, remaining: 300 });
  expect(await run(full)).toEqual({ scored: 300, errors: 0, remaining: 0 });
}, 60_000);

it("looks at no run twice in one pass", async () => {
  const asked: string[] = [], skips = defineScorer({ id: "skips", score: ({ input }) => { asked.push(JSON.stringify(input)); return null; } });
  const { agent, run, store } = await setup(hello(8), { scorers: [skips] }), runs: string[] = [];
  for (let i = 0; i < 8; i++) runs.push((await agent.generate(`Case ${i}`)).streamId);
  const { id, version } = (await store.claimMonitor({ agentId: agent.id, scope: {}, since: PAST }))!, at = new Date().toISOString();
  // Six wait and most of them have left the sample since, so the pass gets through them and lists again.
  await store.finishMonitor(id, version, { scannedTo: PAST, recent: [], pending: runs.slice(0, 6).map((run) => ({ id: run, at, tries: 0, scorers: null, waitsFor: null })) });
  // Four of the six are left, whatever their ids are.
  const place = (run: string) => createHash("sha256").update(run).digest().readUInt32BE() / 2 ** 32, sample = runs.slice(0, 6).map(place).sort((a, b) => a - b)[4]!;
  const kept = runs.filter((run) => place(run) < sample);
  const pass = await run({ scorers: ["skips"], limit: 5, sample });
  expect(new Set(asked).size).toBe(asked.length);
  expect(pass).toEqual({ scored: Math.min(5, kept.length), errors: 0, remaining: Math.max(0, kept.length - 5) });
});

it("keeps the scores beside one that the store refuses", async () => {
  const store = new MemoryEvalStore(), save = store.saveRunScores.bind(store);
  const { agent, run, scores } = await setup(hello(2), { scorers: [defineScorer({ id: "odd", score: () => 1 })], store });
  let refuseAll = false;
  vi.spyOn(store, "saveRunScores").mockImplementation(async (rows) => {
    if (rows.some(({ scorer, score }) => scorer === "odd" && (refuseAll || score !== null))) throw new BeavoryError("InvalidData", "Refused");
    return save(rows);
  });
  await agent.generate("Hi");
  expect(await run({ scorers: ["polite", "odd"] })).toEqual({ scored: 0, errors: 1, remaining: 0 });
  expect(await scores({ scorer: "polite" })).toMatchObject([{ score: 1, error: null }]);
  expect(await scores({ scorer: "odd" })).toMatchObject([{ score: null, error: { code: "InvalidData" } }]);
  refuseAll = true;
  await agent.generate("Again");
  expect(await run({ scorers: ["polite", "odd"] })).toEqual({ scored: 0, errors: 1, remaining: 0 });
  expect(await scores({ scorer: "polite" })).toHaveLength(2);
});

it("goes past a score that no store can keep", async () => {
  const wordy = defineScorer({ id: "wordy", score: ({ input }) => ({ score: 1, reason: JSON.stringify(input).includes("Long") ? "x".repeat(200_000) : "Fine" }) });
  const store = new MemoryEvalStore(), save = store.saveRunScores.bind(store);
  const { agent, run, scores } = await setup(hello(3), { scorers: [wordy], store });
  vi.spyOn(store, "saveRunScores").mockImplementation(async (rows) => {
    if (rows.some(({ streamId, score }) => streamId === refused && score !== null)) throw Object.assign(new BeavoryError("InvalidData", "Refused"));
    return save(rows);
  });
  const { streamId: long } = await agent.generate("Long"), { streamId: refused } = await agent.generate("Refused");
  await agent.generate("Good");
  for (let pass = 0; pass < 3; pass++) await run({ scorers: ["wordy"] });
  const stored = await scores();
  expect(stored).toHaveLength(3);
  for (const id of [long, refused]) expect(stored.find(({ streamId }) => streamId === id)).toMatchObject({ score: null, reason: null, error: { code: "InvalidData" } });
});

it("gives up a scorer that never answers, and keeps what the others said", async () => {
  const { agent, run, scores, seen } = await setup(hello(1), { scorers: [defineScorer({ id: "stuck", score: () => new Promise<number>(() => { }) })] });
  await agent.generate("Hi");
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
    const late = new AbortController();
    setTimeout(() => late.abort(new Error("late")), 20);
    return late.signal;
  });
  for (const remaining of [1, 1, 0]) expect(await run({ scorers: ["polite", "stuck"] })).toEqual({ scored: 0, errors: 1, remaining });
  timeout.mockRestore();
  expect(await scores({ scorer: "stuck" })).toMatchObject([{ score: null, error: { message: expect.stringContaining("stuck") } }]);
  expect(seen).toHaveLength(1);
});

it("looks at only some of the runs that have waited for long", async () => {
  const { agent, run, store } = await setup([]), trial = trialAgent(agent);
  const { id, version } = (await store.claimMonitor({ agentId: agent.id, scope: {}, since: PAST }))!, old = new Date(Date.parse(PAST) - HOUR).toISOString();
  await store.finishMonitor(id, version, { scannedTo: PAST, recent: [], pending: Array.from({ length: 250 }, (_, n) => ({ id: `r${n}`, at: old, tries: 0, scorers: null, waitsFor: "end" as const })) });
  const looked = vi.spyOn(trial, "run").mockResolvedValue({ status: "suspended", startedAt: old } as never);
  for (let pass = 1; pass <= 3; pass++) {
    await run();
    expect(looked).toHaveBeenCalledTimes(pass * 100);
  }
  expect(new Set(looked.mock.calls.map(([streamId]) => streamId)).size).toBe(250);
});

it("looks once at a waiting run, and at 100 old ones, also in a pass that lists after its backlog", async () => {
  const { agent, run, store } = await setup([]), trial = trialAgent(agent);
  const { id, version } = (await store.claimMonitor({ agentId: agent.id, scope: {}, since: PAST }))!, old = new Date(Date.parse(PAST) - HOUR).toISOString(), now = new Date().toISOString();
  // By its id a run is in a sample of a half or not.
  const names = (prefix: string, count: number, kept: boolean) => Array.from({ length: 2000 }, (_, n) => `${prefix}${n}`).filter((id) => createHash("sha256").update(id).digest().readUInt32BE() < 2 ** 31 === kept).slice(0, count);
  const [young] = names("young", 1, true);
  const waiting = (id: string, at: string) => ({ id, at, tries: 0, scorers: null, waitsFor: "end" as const }), ready = (id: string) => ({ ...waiting(id, now), waitsFor: null });
  // Two are ready, more than the limit, and have left the sample, so the pass has room to list again.
  await store.finishMonitor(id, version, { scannedTo: PAST, recent: [], pending: [...names("gone", 2, false).map(ready), waiting(young!, now), ...names("r", 250, true).map((id) => waiting(id, old))] });
  const looked = vi.spyOn(trial, "run").mockResolvedValue({ status: "suspended", startedAt: now } as never);
  await run({ limit: 1, sample: 0.5 });
  const asked = looked.mock.calls.map(([id]) => id);
  expect(asked.filter((id) => id === young)).toHaveLength(1);
  expect(asked.filter((id) => /^r\d/.test(id))).toHaveLength(100);
});

it("applies a smaller sample to runs that wait for a pass too", async () => {
  const { agent, run, seen } = await setup(hello(5));
  for (let i = 0; i < 5; i++) await agent.generate("Hi");
  expect(await run({ limit: 1 })).toMatchObject({ remaining: 4 });
  expect(await run({ sample: 0 })).toEqual({ scored: 0, errors: 0, remaining: 0 });
  expect(seen).toHaveLength(1);
});

it("ends a pass that fails only when all its work ended", async () => {
  let release!: () => void;
  const store = new MemoryEvalStore(), save = store.saveRunScores.bind(store), { agent, run } = await setup(hello(2), { store });
  for (const text of ["One", "Two"]) await agent.generate(text);
  let calls = 0, written = false;
  vi.spyOn(store, "saveRunScores").mockImplementation(async (rows) => {
    if (++calls === 2) throw new Error("disk");
    await new Promise<void>((resolve) => { release = resolve; });
    await save(rows);
    written = true;
  });
  const pass = run().then(() => null, (error) => [error.message, written]);
  await vi.waitFor(() => expect(calls).toBe(2));
  setTimeout(release, 20);
  expect(await pass).toEqual(["disk", true]);
});

it("says that the Controller is not ready", async () => {
  const agent = new Agent({ id: `live-${++ids}`, model: new MockModel([]) });
  new Controller({ id: `live-desk-${ids}`, agent });
  const evals = new Evals({ agents: [agent] });
  await expect(evals.feedback.create({ streamId: "s", score: 1 })).rejects.toEqual(code("ControllerNotReady"));
});
