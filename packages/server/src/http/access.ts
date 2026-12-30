import { matchesScope, normalizeScope, type Scope } from "@beavory/core";
import type { AuthOptions } from "../auth.js";
import { BeavoryServerError, SERVER_ERROR_CODE } from "../errors.js";
import { fields, invalid, isDotSegment } from "../runtime/validation.js";
import type { EndpointRequest } from "./endpoint.js";
import { bad, query } from "./protocol.js";

export function snapshotAuth<User extends object>(auth: AuthOptions<User> | undefined): Readonly<AuthOptions<User>> | undefined {
  if (auth === undefined) return;
  fields(auth, ["provider", "authorize", "scope"]);
  const { provider, authorize, scope } = auth;
  if (!provider || typeof provider.authenticate !== "function") invalid("auth.provider must implement authenticate");
  for (const callback of [authorize, scope])
    if (callback !== undefined && typeof callback !== "function") invalid("Auth callbacks must be functions");
  return Object.freeze({ provider, authorize: authorize?.bind(auth), scope: scope?.bind(auth) });
}

/** `endpoint` is the matched route's path and `param` its decoded parameters. */
export async function authenticate(request: Request, auth: AuthOptions<any>, endpoint: string, param: (name: string) => string | undefined): Promise<Scope | undefined> {
  const user: unknown = await auth.provider.authenticate(request.clone());
  if (user === null) throw new BeavoryServerError(SERVER_ERROR_CODE.UNAUTHORIZED, "Authentication required");
  if (!user || typeof user !== "object" || Array.isArray(user)) invalidResult();
  if (auth.authorize) {
    const allowed: unknown = await auth.authorize({ user, request: atPath(request.clone(), endpoint, param) });
    if (typeof allowed !== "boolean") invalidResult();
    if (!allowed) throw new BeavoryServerError(SERVER_ERROR_CODE.FORBIDDEN, "Request not permitted");
  }
  if (auth.scope) {
    const value: unknown = await auth.scope(user);
    if (!value || typeof value !== "object" || Array.isArray(value)) invalidResult();
    try { return normalizeScope(value as Scope); }
    catch { invalidResult(); }
  }
}
/**
 * The request with its path as the client package writes it. Routers also match other spellings, such as `r%65viewer`
 * for `reviewer`, which would slip past a policy that compares paths. No URL can carry an id of dots only: it would
 * become another path, so it is refused.
 */
function atPath(request: Request, endpoint: string, param: (name: string) => string | undefined): Request {
  const url = new URL(request.url), pathname = endpoint.replace(/:(\w+)/g, (_, name: string) => {
    const value = param(name)!;
    return isDotSegment(value) ? bad(name + " must be an addressable URL segment") : encodeURIComponent(value);
  });
  if (url.pathname === pathname) return request;
  url.pathname = pathname;
  return new Request(url, request);
}
function invalidResult(): never {
  throw new BeavoryServerError(SERVER_ERROR_CODE.INVALID_AUTH_RESULT, "Invalid authentication policy result");
}
export function scoped(boundary: Scope | undefined, requested?: Scope): Scope | undefined {
  if (boundary === undefined) return requested;
  const extra = requested === undefined ? {} : normalizeScope(requested);
  if (Object.keys(boundary).some(key => Object.hasOwn(extra, key) && extra[key] !== boundary[key]))
    throw new BeavoryServerError(SERVER_ERROR_CODE.FORBIDDEN, "Scope conflicts with authenticated identity");
  return normalizeScope({ ...extra, ...boundary });
}
/** A GET route's query: `scope` is a filter within the authenticated scope, as on lists; `fields` are the route's own. */
export function readQuery(c: EndpointRequest, fields: readonly string[] = []): { scope: Scope | undefined; query: Record<string, any> } {
  const { scope, ...rest } = query(c, [...fields, "scope"]);
  return { scope: scoped(c.scope, scope), query: rest };
}
/** The scope of a GET route that takes only `?scope`. */
export function readScope(c: EndpointRequest): Scope | undefined {
  return readQuery(c).scope;
}
export function visible(scope: Scope, boundary?: Scope): boolean {
  return boundary === undefined || matchesScope(scope, boundary);
}
