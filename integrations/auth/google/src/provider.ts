import { createRemoteJWKSet, customFetch, jwtVerify, errors, type JWTPayload } from "jose";
import { TessarServerError, type AuthProvider } from "@tessar/server";
import type { z } from "zod";

const INVALID_CONFIGURATION = "InvalidConfiguration";
const AUTHORIZATION_HEADER = "authorization";
const BEARER_PATTERN = /^Bearer ([^\s]+)$/i;
// An unreachable or malformed JWKS is a provider failure (500), not a rejected token (401).
const PROVIDER_FAILURE_CODES = new Set([errors.JOSEError.code, errors.JWKSInvalid.code, errors.JWKSTimeout.code]);
const GOOGLE_JWKS_URI = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
const JWT_ALGORITHM = "RS256";
const REQUIRED_CLAIMS = ["exp", "iat", "sub"];
const OPTION_KEYS = ["clientId", "fetch", "claimsSchema"];
export interface GoogleUser extends JWTPayload { sub: string; exp: number }
/** The schema's output with a claimsSchema, the verified claims without one; both when the schema may be undefined. */
type ClaimsUser<C> = C extends z.ZodType ? z.output<C> : GoogleUser;
export interface GoogleAuthOptions<C extends z.ZodType<object> | undefined = undefined> {
  clientId: string;
  fetch?: typeof globalThis.fetch;
  /** Parses the verified claims; the user is its output, and claims that fail it authenticate as null (401). */
  claimsSchema?: C;
}
export class GoogleAuth<C extends z.ZodType<object> | undefined = undefined> implements AuthProvider<ClaimsUser<C>> {
  private readonly clientId: string;
  private readonly keys: ReturnType<typeof createRemoteJWKSet>;
  private readonly claimsSchema?: z.ZodType<object>;
  // The required-key member infers C with its undefined, so a schema that may be absent types the user as either shape;
  // the last member accepts the public options type from a generic caller.
  constructor(options: GoogleAuthOptions<C> & { claimsSchema: C } | GoogleAuthOptions | GoogleAuthOptions<C>) {
    if (Object.keys(options ?? {}).some(key => !OPTION_KEYS.includes(key)))
      throw new TessarServerError(INVALID_CONFIGURATION, "Unexpected configuration fields");
    if (!options || typeof options.clientId !== "string" || !options.clientId.trim() || options.fetch !== undefined && typeof options.fetch !== "function")
      throw new TessarServerError(INVALID_CONFIGURATION, "Google clientId and an optional fetch function are required");
    if (options.claimsSchema !== undefined && typeof options.claimsSchema?.safeParseAsync !== "function")
      throw new TessarServerError(INVALID_CONFIGURATION, "Google claimsSchema must be a Zod schema");
    this.clientId = options.clientId;
    this.keys = createRemoteJWKSet(new URL(GOOGLE_JWKS_URI), { [customFetch]: options.fetch });
    this.claimsSchema = options.claimsSchema;
  }
  async authenticate(request: Request): Promise<ClaimsUser<C> | null> {
    const token = BEARER_PATTERN.exec(request.headers.get(AUTHORIZATION_HEADER) ?? "")?.[1];
    if (!token) return null;
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, this.keys, { algorithms: [JWT_ALGORITHM], requiredClaims: REQUIRED_CLAIMS, issuer: GOOGLE_ISSUERS, audience: this.clientId }));
    } catch (error) { if (error instanceof errors.JOSEError && !PROVIDER_FAILURE_CODES.has(error.code)) return null; throw error; }
    if (typeof payload.sub !== "string" || !payload.sub.trim()) return null;
    if (!this.claimsSchema) return payload as ClaimsUser<C>;
    // Issues are dropped: they may quote claim values, and a 401 echoes nothing.
    const claims = await this.claimsSchema.safeParseAsync(payload);
    return claims.success ? claims.data as ClaimsUser<C> : null;
  }
}
