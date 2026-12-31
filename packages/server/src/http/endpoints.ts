import { errorInfo } from "@beavory/core";
import type { RuntimeContext } from "../runtime/context.js";
import { HTTP_ERROR_CODE, ROUTE_PARAM } from "./protocol.js";
import { registerAgents } from "./routes/agents.js";
import { controllerId, registerSessions } from "./routes/sessions.js";
import { registerPlugins } from "./routes/plugins.js";
import { registerThreads } from "./routes/threads.js";
import { registerRecords } from "./routes/records.js";
import { registerState } from "./routes/state.js";
import { registerGraphs } from "./routes/graphs.js";
import { registerEvals } from "./routes/evals.js";
import { EndpointRouter, type Endpoint, type EndpointRequest, type EndpointResult } from "./endpoint.js";

export function endpoints(runtime: RuntimeContext): readonly Endpoint[] {
  const router = new EndpointRouter(), { errors } = runtime;
  registerAgents(router, () => runtime.registry, runtime.hub, errors);
  registerPlugins(router, () => runtime.registry, runtime.plugins);
  registerSessions(router, () => runtime.registry, () => runtime.sessions, errors);
  registerThreads(router, () => runtime.registry, () => runtime.sessions, errors);
  registerRecords(router, () => runtime.registry);
  registerState(router, () => runtime.registry, () => runtime.sessions, runtime.hub, errors);
  registerGraphs(router, () => runtime.registry, runtime, errors);
  registerEvals(router, () => runtime.registry, errors);
  return router.routes;
}

export async function handleEndpoint(runtime: RuntimeContext, endpoint: Endpoint, request: EndpointRequest): Promise<EndpointResult> {
  try { return await endpoint.handle(request); }
  catch (error) {
    const sessionId = request.param(ROUTE_PARAM.SESSION_ID);
    if (sessionId !== undefined && errorInfo(error).code === HTTP_ERROR_CODE.COMMIT_CONFLICT) {
      // Dropping the stale handle is cleanup; a failed lookup (say, a just-closed Session) must not replace the 409.
      try {
        const id = controllerId(runtime.registry, request);
        runtime.sessions.invalidate(id, await runtime.sessions.get(id, sessionId, request.scope));
      } catch { }
    }
    throw error;
  }
}
