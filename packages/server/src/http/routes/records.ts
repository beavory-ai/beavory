import { json, type EndpointRequest, type EndpointRouter } from "../endpoint.js";
import { body, query, required, ROUTE_PARAM, HTTP_STATUS, SCOPED_PAGE_QUERY_FIELDS } from "../protocol.js";
import type { RuntimeRegistry } from "../../runtime/runtime-registry.js";
import { AGENT_PATH } from "./agents.js";
import { controllerId } from "./sessions.js";
import { scoped } from "../access.js";
import { DATA_TARGET, TessarError } from "@tessar/core";

const INVALID_DATA = "InvalidData";

/** A stored row that no longer matches its definition is server-side drift, not a client error: it answers 500 and is logged. */
async function storedRows<T>(read: Promise<T>): Promise<T> {
  try {
    return await read;
  } catch (error) {
    if (TessarError.isInstance(error) && error.code === INVALID_DATA && error.details?.target === DATA_TARGET.RECORD)
      throw new Error("A stored record does not match its definition", { cause: error });
    throw error;
  }
}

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
    return json(await storedRows(records.list(definition, { ...options, scope: scoped(c.scope, options.scope) })));
  });
  app.get(path + "/:recordId", async c => {
    const { records, definition } = resolve(c);
    const options = query(c, ["scope"]);
    return json(required(await storedRows(records.get(definition, c.param(ROUTE_PARAM.RECORD_ID)!, { scope: scoped(c.scope, options.scope) }))));
  });
}
