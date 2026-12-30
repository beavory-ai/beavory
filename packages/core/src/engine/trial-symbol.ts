/**
 * Where `@beavory/evals` and Code Mode meet core, on four objects: the signal of a call that is a trial (its AgentTrial),
 * every Agent (what a trial needs to know of it), a tool that asks the trial for its inner calls, and the execution
 * context of such a tool. A shared symbol instead of an export: it is not an API, and it still works when an application
 * has two copies of core.
 */
export const TRIAL = Symbol.for("beavory.agentTrial");
