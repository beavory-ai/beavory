import { expectTypeOf, test } from "vitest";
import type {
  AgentClient, AgentTypes, GenerateResult, GraphClient, GraphTypes, GraphOutcomeData, GraphStreamEvent, JsonObject, JsonValue, Register, SessionClient, State,
  BeavoryClient,
} from "../src/index.js";

// The registered case is tests/fixtures/client-register: an augmented Register would type every client in this program.
test("without a Register every client type is the JSON wire type", () => {
  if (false) {
    const client = {} as BeavoryClient;
    expectTypeOf<keyof Register>().toEqualTypeOf<never>();
    expectTypeOf(client.getAgent("x")).toEqualTypeOf<AgentClient>();
    expectTypeOf(client.getGraph("x")).toEqualTypeOf<GraphClient>();
    expectTypeOf(client.getAgent).parameter(0).toEqualTypeOf<string>();
    expectTypeOf(client.getGraph).parameter(0).toEqualTypeOf<string>();
    const agent = client.getAgent("x");
    void agent.generate("hi");
    void agent.generate("hi", { context: { any: "json" } });
    expectTypeOf<Awaited<ReturnType<typeof agent.generate>>>().toEqualTypeOf<GenerateResult>();
    expectTypeOf<GenerateResult["output"]>().toEqualTypeOf<JsonValue | null>();
    expectTypeOf<NonNullable<GenerateResult["interrupt"]>["definitionId"]>().toEqualTypeOf<string>();
    expectTypeOf<State["tools"][number]["output"]>().toEqualTypeOf<JsonValue | null>();
    expectTypeOf<Awaited<ReturnType<SessionClient["state"]["get"]>>>().toEqualTypeOf<State>();
    void client.getGraph("x").run({ any: "json" });
    expectTypeOf<Awaited<ReturnType<GraphClient["run"]>>>().toEqualTypeOf<GraphOutcomeData>();
    expectTypeOf<GraphOutcomeData["state"]>().toEqualTypeOf<JsonObject>();
    expectTypeOf<Extract<GraphStreamEvent, { type: "step.end" }>["state"]>().toEqualTypeOf<JsonObject>();
  }
});

test("the constraints of exported client classes are exported, so a generic helper can name them", () => {
  if (false) {
    const agentId = <A extends AgentTypes>(agent: AgentClient<A>) => agent.id;
    const graphId = <G extends GraphTypes>(graph: GraphClient<G>) => graph.id;
    const client = {} as BeavoryClient;
    expectTypeOf(agentId(client.getAgent("x"))).toEqualTypeOf<string>();
    expectTypeOf(graphId(client.getGraph("x"))).toEqualTypeOf<string>();
  }
});
