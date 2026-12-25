import { assertStorableJson } from "@beavory/core";
import { noContent, type EndpointRequest, type EndpointRouter } from "../endpoint.js";
import { bad, body, required, HTTP_ERROR_MESSAGE, ROUTE_PARAM } from "../protocol.js";
import { scoped } from "../access.js";
import type { HttpCalls } from "../../runtime/calls.js";

/** The route a client's `signal` uses: it aborts the signal of one `generate`, `run` or `stream` call; `owner` checks the Agent or graph and names it. */
export function registerCallAbort(app: EndpointRouter, path: string, calls: HttpCalls, owner: (c: EndpointRequest) => string): void {
  app.post(path + "/calls/:callId/abort", async c => {
    const { reason, scope } = await body(c, ["reason", "scope"]);
    if (reason !== undefined && typeof reason !== "string") bad(HTTP_ERROR_MESSAGE.REASON_MUST_BE_STRING);
    // A signal cannot refuse a reason, so the route does.
    if (reason !== undefined) assertStorableJson(reason);
    if (!await calls.abort(owner(c), c.param(ROUTE_PARAM.CALL_ID)!, reason, scoped(c.scope, scope))) required(null);
    return noContent();
  });
}
