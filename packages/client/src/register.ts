import type { GraphInterrupt, InterruptRecord, JsonObject, JsonValue } from "./wire.js";

/**
 * Types the client from your server's Tessar, once per application:
 * `declare module "@tessar/client" { interface Register { tessar: typeof tessar } }`. Without it every type is JSON.
 */
export interface Register { }

/** One Agent's types as `Tessar["~types"]` holds them: context input, interrupt views, answers and tools. */
export interface AgentTypes {
  context: unknown;
  interrupt: unknown;
  answer: unknown;
  /** By tool name: `{ input, output, progress }`. */
  tools: object;
}
/** One graph's types as `Tessar["~types"]` holds them. */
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
type Types = Register extends { tessar: { "~types": infer T } } ? T : {};
/** The registered entries by id; any id with the JSON types when nothing is registered, so nothing becomes `never`. */
type ById<M, Untyped> = [keyof M] extends [never] ? Record<string, Untyped> : M;
export type RegisteredAgents = ById<Types extends { agents: infer M extends Record<string, AgentTypes> } ? M : {}, UntypedAgent>;
export type RegisteredGraphs = ById<Types extends { graphs: infer M extends Record<string, GraphTypes> } ? M : {}, UntypedGraph>;
