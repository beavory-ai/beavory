import { createRemoteJWKSet, customFetch, jwtVerify, errors, type JWTPayload } from "jose";
import { BeavoryServerError, type AuthProvider } from "@beavory/server";
import type { z } from "zod";

const INVALID_CONFIGURATION = "InvalidConfiguration";
const AUTHORIZATION_HEADER = "authorization";
const BEARER_PATTERN = /^Bearer ([^\s]+)$/i;
// An unreachable or malformed JWKS is a provider failure (500), not a rejected token (401).
const PROVIDER_FAILURE_CODES = new Set([errors.JOSEError.code, errors.JWKSInvalid.code, errors.JWKSTimeout.code]);
const JWT_ALGORITHM = "RS256";
const REQUIRED_CLAIMS = ["exp", "nbf", "sub", "sid"];
const JWKS_PATH = "/.well-known/jwks.json";
const HTTPS_PROTOCOL = "https:";
const PENDING_SESSION = "pending";
const OPTION_KEYS = ["issuer", "authorizedParties", "fetch", "claimsSchema"];
export interface ClerkUser extends JWTPayload { sub: string; sid: string; exp: number }
/** The schema's output with a claimsSchema, the verified claims without one; both when the schema may be undefined. */
type ClaimsUser<C> = C extends z.ZodType ? z.output<C> : ClerkUser;
export interface ClerkAuthOptions<C extends z.ZodType<object> | undefined = undefined> {
  issuer: string;
  authorizedParties?: readonly string[];
  fetch?: typeof globalThis.fetch;
  /** Parses the verified claims; the user is its output, and claims that fail it authenticate as null (401). */
  claimsSchema?: C;
}
export class ClerkAuth<C extends z.ZodType<object> | undefined = undefined> implements AuthProvider<ClaimsUser<C>> {
  private readonly issuer: string;
  private readonly authorizedParties?: readonly string[];
  private readonly keys: ReturnType<typeof createRemoteJWKSet>;
  private readonly claimsSchema?: z.ZodType<object>;
  // The required-key member infers C with its undefined, so a schema that may be absent types the user as either shape;
  // the last member accepts the public options type from a generic caller.
  constructor(options: ClerkAuthOptions<C> & { claimsSchema: C } | ClerkAuthOptions | ClerkAuthOptions<C>) {
    if (Object.keys(options ?? {}).some(key => !OPTION_KEYS.includes(key)))
      throw new BeavoryServerError(INVALID_CONFIGURATION, "Unexpected configuration fields");
    let issuer: URL;
    try { issuer = new URL(options.issuer); }
    catch { throw new BeavoryServerError(INVALID_CONFIGURATION, "Clerk issuer must be a valid HTTPS origin"); }
    if (issuer.protocol !== HTTPS_PROTOCOL || issuer.username || issuer.password || issuer.pathname !== "/" || issuer.search || issuer.hash ||
      options.authorizedParties !== undefined && (!Array.isArray(options.authorizedParties) || !options.authorizedParties.length || options.authorizedParties.some(value => typeof value !== "string" || !value.trim())) ||
      options.fetch !== undefined && typeof options.fetch !== "function")
      throw new BeavoryServerError(INVALID_CONFIGURATION, "Clerk requires an HTTPS issuer and nonempty authorized parties when specified");
    if (options.claimsSchema !== undefined && typeof options.claimsSchema?.safeParseAsync !== "function")
      throw new BeavoryServerError(INVALID_CONFIGURATION, "Clerk claimsSchema must be a Zod schema");
    this.issuer = issuer.origin;
    this.authorizedParties = options.authorizedParties && [...options.authorizedParties];
    this.keys = createRemoteJWKSet(new URL(JWKS_PATH, issuer), { [customFetch]: options.fetch });
    this.claimsSchema = options.claimsSchema;
  }
  async authenticate(request: Request): Promise<ClaimsUser<C> | null> {
    const token = BEARER_PATTERN.exec(request.headers.get(AUTHORIZATION_HEADER) ?? "")?.[1];
    if (!token) return null;
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, this.keys, { algorithms: [JWT_ALGORITHM], requiredClaims: REQUIRED_CLAIMS, issuer: this.issuer }));
    } catch (error) { if (error instanceof errors.JOSEError && !PROVIDER_FAILURE_CODES.has(error.code)) return null; throw error; }
    if (typeof payload.sub !== "string" || !payload.sub.trim() || typeof payload.sid !== "string" || !payload.sid.trim() || payload.sts === PENDING_SESSION ||
      this.authorizedParties && (typeof payload.azp !== "string" || !this.authorizedParties.includes(payload.azp))) return null;
    if (!this.claimsSchema) return payload as ClaimsUser<C>;
    // Issues are dropped: they may quote claim values, and a 401 echoes nothing.
    const claims = await this.claimsSchema.safeParseAsync(payload);
    return claims.success ? claims.data as ClaimsUser<C> : null;
  }
}
