import { URLPattern } from "node:url";
import { BeavoryServerError } from "../errors.js";
import type { RuntimeContext } from "../runtime/context.js";
import type { ServerOptions } from "../types.js";
import { authenticate } from "./access.js";
import { endpoints, handleEndpoint } from "./endpoints.js";
import { openapiDocument } from "./openapi.js";
import { DEFAULT_OPENAPI_PATH } from "./paths.js";
import { describeHttpError, limitBody, requireJsonContent, routeParam, CONTENT_TYPE_HEADER, HTTP_STATUS, HTTP_ERROR_CODE, HTTP_ERROR_MESSAGE } from "./protocol.js";
import { SSE_HEADERS, SseTransport } from "./sse.js";

const METHOD = { GET: "GET", HEAD: "HEAD" } as const;

export class ServerApplication {
  private readonly routes;
  private readonly openapiPath;
  private readonly document;
  private readonly transport;

  constructor(private readonly runtime: RuntimeContext, private readonly config: ServerOptions<any> = {}) {
    this.transport = new SseTransport(runtime.errors);
    const routes = endpoints(runtime);
    this.routes = routes.map(endpoint => ({ endpoint, pattern: new URLPattern({ pathname: endpoint.path }) }));
    this.openapiPath = config.openapiPath ?? DEFAULT_OPENAPI_PATH;
    this.document = openapiDocument(routes, config.prefix ?? "");
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const head = request.method === METHOD.HEAD;
    const method = head ? METHOD.GET : request.method;
    try {
      if (method === METHOD.GET && url.pathname === this.openapiPath)
        return head ? new Response(null) : Response.json(this.document);
      for (const { endpoint, pattern } of this.routes) {
        if (endpoint.method !== method) continue;
        const match = pattern.exec({ pathname: url.pathname });
        if (!match) continue;
        requireJsonContent(method, request.headers.get(CONTENT_TYPE_HEADER));
        const input = limitBody(request);
        return await this.runtime.sessions.request(async () => {
          const param = (name: string) => routeParam(match.pathname.groups[name]);
          const scope = this.config.auth ? await authenticate(input, this.config.auth, endpoint.path, param) : undefined;
          const result = await handleEndpoint(this.runtime, endpoint, {
            scope,
            prefix: this.config.prefix ?? "",
            param,
            queries: () => {
              const values: Record<string, string[]> = Object.create(null);
              for (const [key, value] of url.searchParams) (values[key] ??= []).push(value);
              return values;
            },
            readJson: () => input.json(),
          });
          if ("subscribe" in result)
            return new Response(head ? null : this.transport.open(result.subscribe), { headers: { ...SSE_HEADERS, ...result.headers } });
          if ("events" in result)
            return new Response(head ? null : this.transport.openEvents(result.events), { headers: { ...SSE_HEADERS, ...result.headers } });
          const { status, payload } = result;
          return head || status === HTTP_STATUS.NO_CONTENT ? new Response(null, { status }) : Response.json(payload, { status });
        });
      }
      throw new BeavoryServerError(HTTP_ERROR_CODE.NOT_FOUND, HTTP_ERROR_MESSAGE.NOT_FOUND);
    } catch (error) {
      const { status, payload } = describeHttpError(error, this.runtime.errors.exposed);
      return head ? new Response(null, { status }) : Response.json(payload, { status });
    }
  }

  shutdown(): void { this.transport.close(); }
}
