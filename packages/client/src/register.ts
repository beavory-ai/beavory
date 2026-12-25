import type { GraphInterrupt, InterruptRecord, JsonObject, JsonValue } from "./wire.js";

/**
 * Types the client from your server's Beavory, once per application:
 * `declare module "@beavory/client" { interface Register { beavory: typeof beavory } }`. Without it every type is JSON.
 */
export interface Register { }

/** One Agent's types as `Beavory["~types"]` holds them: context input, interrupt views, answers and tools. */
export interface AgentTypes {
  context: unknown;
  interrupt: unknown;
  answer: unknown;
  /** By tool name: `{ input, output, progress }`. */
  tools: object;
}
/** One graph's types as `Beavory["~types"]` holds them. */
export interface GraphTypes {
  input: unknown;
  state: unknown;
  context: unknown;
  interrupt: unknown;
  answer: unknown;
}
export type UntypedAgent = {
  context: JsonObject;
  interrupt: InterruptRecord;
  answer: { interrupt: { id: string }; value: JsonValue };
  tools: Record<string, { output: JsonValue; progress: JsonValue }>;
};
export type UntypedGraph = {
  input: JsonObject;
  state: JsonObject;
  context: JsonObject;
  interrupt: GraphInterrupt;
  answer: { interrupt: { id: string }; value: JsonValue };
};
type Types = Register extends { beavory: { "~types": infer T } } ? T : {};
type Agents = Types extends { agents: infer M extends Record<string, AgentTypes> } ? M : {};
type Graphs = Types extends { graphs: infer M extends Record<string, GraphTypes> } ? M : {};
/** Nothing registered (no `Register`, or a Beavory without Agents and graphs): any id, with the JSON types. */
type Unregistered = [keyof Agents | keyof Graphs] extends [never] ? true : false;
/** The registered Agents' types by id. */
export type RegisteredAgents = Unregistered extends true ? Record<string, UntypedAgent> : Agents;
/** The registered graphs' types by id. */
export type RegisteredGraphs = Unregistered extends true ? Record<string, UntypedGraph> : Graphs;
/** Any registered entry, for an id known only as a string; the JSON types when that side registers nothing, as on the server. */
export type AnyRegistered<M, Untyped> = [M[keyof M]] extends [never] ? Untyped : M[keyof M];
