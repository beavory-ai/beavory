import type { Scope } from "@beavory/core";
import { HTTP_STATUS, query } from "./protocol.js";
import type { EventSubscription, StateSubscription } from "./sse.js";

const METHOD = { GET: "GET", POST: "POST", PUT: "PUT", PATCH: "PATCH", DELETE: "DELETE" } as const;

export interface EndpointRequest {
  readonly scope?: Scope;
  /** Mount prefix of the API, for links to other resources. */
  readonly prefix: string;
  param(name: string): string | undefined;
  queries(): Record<string, string[]>;
  readJson(): unknown | Promise<unknown>;
}

/** A stream may name response headers, which are sent before its first event. */
export type EndpointResult =
  | { status: number; payload: unknown }
  | { subscribe: StateSubscription; headers?: Record<string, string> }
  | { events: EventSubscription; headers?: Record<string, string> };

export interface Endpoint {
  readonly method: typeof METHOD[keyof typeof METHOD];
  readonly path: string;
  readonly handle: (request: EndpointRequest) => EndpointResult | Promise<EndpointResult>;
}

export class EndpointRouter {
  readonly routes: Endpoint[] = [];
  get(path: string, handle: Endpoint["handle"]): void { this.routes.push({ method: METHOD.GET, path, handle }); }
  // Write routes take their input from the body; reject any query before they act.
  post(path: string, handle: Endpoint["handle"]): void { this.routes.push({ method: METHOD.POST, path, handle: noQuery(handle) }); }
  put(path: string, handle: Endpoint["handle"]): void { this.routes.push({ method: METHOD.PUT, path, handle: noQuery(handle) }); }
  patch(path: string, handle: Endpoint["handle"]): void { this.routes.push({ method: METHOD.PATCH, path, handle: noQuery(handle) }); }
  delete(path: string, handle: Endpoint["handle"]): void { this.routes.push({ method: METHOD.DELETE, path, handle }); }
}

function noQuery(handle: Endpoint["handle"]): Endpoint["handle"] {
  return request => { query(request, []); return handle(request); };
}
export function json(payload: unknown, status: number = HTTP_STATUS.OK): EndpointResult { return { status, payload }; }
export function noContent(): EndpointResult { return { status: HTTP_STATUS.NO_CONTENT, payload: undefined }; }
