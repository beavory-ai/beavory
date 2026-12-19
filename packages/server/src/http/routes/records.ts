import { json, type EndpointRequest, type EndpointRouter } from "../endpoint.js";
import { body, query, required, ROUTE_PARAM, HTTP_STATUS, SCOPED_PAGE_QUERY_FIELDS } from "../protocol.js";
import type { RuntimeRegistry } from "../../runtime/runtime-registry.js";
import { AGENT_PATH } from "./agents.js";
import { controllerId } from "./sessions.js";
import { scoped } from "../access.js";

export function registerRecords(app: EndpointRouter, runtimes: () => RuntimeRegistry) {
  const store = (c: EndpointRequest) => required(runtimes().records.get(controllerId(runtimes(), c)));
  // Only registered namespaces are served: every stored record is validated by its definition.
  const resolve = (c: EndpointRequest) => {
    const records = store(c);
    return { records, definition: required(records.definition(c.param(ROUTE_PARAM.NAMESPACE)!)) };
  };
  const path = AGENT_PATH + "/records/:namespace";
  app.post(path, async c => {
    const { records, definition } = resolve(c);
    const value = await body(c, ["id", "scope", "data"]);
    return json(await records.append(definition, { ...value, scope: scoped(c.scope, value.scope), data: value.data }), HTTP_STATUS.CREATED);
  });
  app.get(path, async c => {
    const { records, definition } = resolve(c);
    const options = query(c, SCOPED_PAGE_QUERY_FIELDS);
    return json(await records.list(definition, { ...options, scope: scoped(c.scope, options.scope) }));
  });
  app.get(path + "/:recordId", async c => {
    const { records, definition } = resolve(c);
    const options = query(c, ["scope"]);
    return json(required(await records.get(definition, c.param(ROUTE_PARAM.RECORD_ID)!, { scope: scoped(c.scope, options.scope) })));
  });
}
