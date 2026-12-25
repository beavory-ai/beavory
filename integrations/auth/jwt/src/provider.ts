import { jwtVerify, errors, type JWTPayload } from "jose";
import { BeavoryServerError, type AuthProvider } from "@beavory/server";
import type { z } from "zod";

const INVALID_CONFIGURATION = "InvalidConfiguration";
const AUTHORIZATION_HEADER = "authorization";
const BEARER_PATTERN = /^Bearer ([^\s]+)$/i;
const JWT_ALGORITHM = "HS256";
const MIN_SECRET_BYTES = 32;
const REQUIRED_CLAIMS = ["sub", "exp"];
const OPTION_KEYS = ["secret", "issuer", "audience", "claimsSchema"];
type Restriction = string | readonly string[];
// A padded value can never match a claim, so only trimmed strings are accepted.
const isNonemptyString = (value: unknown) => typeof value === "string" && value !== "" && value.trim() === value;
// Copied before the check: jwtVerify takes a mutable array, and the caller's array may change later.
const copyRestriction = (value: unknown): unknown => Array.isArray(value) ? [...value] : value;
const isRestriction = (value: unknown): value is string | string[] =>
  Array.isArray(value) ? value.length > 0 && value.every(isNonemptyString) : isNonemptyString(value);
export interface JwtUser extends JWTPayload { sub: string; exp: number }
/** The schema's output with a claimsSchema, the verified claims without one; both when the schema may be undefined. */
type ClaimsUser<C> = C extends z.ZodType ? z.output<C> : JwtUser;
export interface JwtAuthOptions<C extends z.ZodType<object> | undefined = undefined> {
  secret: string;
  issuer?: Restriction;
  audience?: Restriction;
  /** Parses the verified claims; the user is its output, and claims that fail it authenticate as null (401). */
  claimsSchema?: C;
}
export class JwtAuth<C extends z.ZodType<object> | undefined = undefined> implements AuthProvider<ClaimsUser<C>> {
  private readonly key: Uint8Array;
  private readonly options: Readonly<{ issuer?: string | string[]; audience?: string | string[] }>;
  private readonly claimsSchema?: z.ZodType<object>;
  // The required-key member infers C with its undefined, so a schema that may be absent types the user as either shape;
  // the last member accepts the public options type from a generic caller.
  constructor(options: JwtAuthOptions<C> & { claimsSchema: C } | JwtAuthOptions | JwtAuthOptions<C>) {
    if (Object.keys(options ?? {}).some(key => !OPTION_KEYS.includes(key)))
      throw new BeavoryServerError(INVALID_CONFIGURATION, "Unexpected configuration fields");
    const secret = options?.secret;
    if (typeof secret !== "string") throw new BeavoryServerError(INVALID_CONFIGURATION, "JWT secret is required");
    const issuer = copyRestriction(options.issuer), audience = copyRestriction(options.audience);
    this.key = new TextEncoder().encode(secret);
    if (this.key.length < MIN_SECRET_BYTES || [issuer, audience].some(value => value !== undefined && !isRestriction(value)))
      throw new BeavoryServerError(INVALID_CONFIGURATION, "JWT requires a secret of at least 32 bytes and, when specified, an issuer/audience that is a nonempty trimmed string or a nonempty array of them");
    if (options.claimsSchema !== undefined && typeof options.claimsSchema?.safeParseAsync !== "function")
      throw new BeavoryServerError(INVALID_CONFIGURATION, "JWT claimsSchema must be a Zod schema");
    this.options = Object.freeze({ issuer: issuer as string | string[] | undefined, audience: audience as string | string[] | undefined });
    this.claimsSchema = options.claimsSchema;
  }
  async authenticate(request: Request): Promise<ClaimsUser<C> | null> {
    const token = BEARER_PATTERN.exec(request.headers.get(AUTHORIZATION_HEADER) ?? "")?.[1];
    if (!token) return null;
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, this.key, { algorithms: [JWT_ALGORITHM], requiredClaims: REQUIRED_CLAIMS, issuer: this.options.issuer, audience: this.options.audience }));
    } catch (error) { if (error instanceof errors.JOSEError) return null; throw error; }
    if (typeof payload.sub !== "string" || !payload.sub.trim() || typeof payload.exp !== "number") return null;
    if (!this.claimsSchema) return payload as ClaimsUser<C>;
    // Issues are dropped: they may quote claim values, and a 401 echoes nothing.
    const claims = await this.claimsSchema.safeParseAsync(payload);
    return claims.success ? claims.data as ClaimsUser<C> : null;
  }
}
