import { json, type EndpointRouter } from "../endpoint.js";
import { EventEnvelope, stateChanged } from "@beavory/core";
import type { ErrorView } from "../error-view.js";
import type { RuntimeRegistry } from "../../runtime/runtime-registry.js";
import type { SessionRegistry } from "../../runtime/session-registry.js";
import type { ThreadStateHub } from "../../runtime/thread-state-hub.js";
import { controllerId as controllerOf, SESSION_PATH } from "./sessions.js";
import { readScope } from "../access.js";
import { idHeaders, ROUTE_PARAM } from "../protocol.js";

export function registerState(app: EndpointRouter, runtimes: () => RuntimeRegistry, sessions: () => SessionRegistry, hub: ThreadStateHub, errors: ErrorView) {
  app.get(SESSION_PATH + "/state", async c => {
    const scope = readScope(c);
    const controllerId = controllerOf(runtimes(), c);
    return json(errors.result(await hub.getSnapshot(controllerId, await sessions().get(controllerId, c.param(ROUTE_PARAM.SESSION_ID)!, scope))));
  });
  app.get(SESSION_PATH + "/state/stream", async c => {
    const scope = readScope(c);
    const controllerId = controllerOf(runtimes(), c);
    const session = await sessions().get(controllerId, c.param(ROUTE_PARAM.SESSION_ID)!, scope);
    await hub.getSnapshot(controllerId, session);
    return {
      headers: idHeaders({ threadId: session.thread.getId() }), subscribe: (push, end) => {
        const off = hub.subscribe(controllerId, session, push, end);
        try {
          const state = hub.snapshot(controllerId, session);
          push(new EventEnvelope(stateChanged, { state }, {
            controllerId, agentId: session.agent.id, sessionId: session.id, scope: session.scope(), threadId: session.thread.getId() ?? undefined,
          }));
        } catch (error) { console.error(error); end(); }
        return () => { off(); void sessions().prune().catch(error => console.error(error)); };
      }
    };
  });
}
