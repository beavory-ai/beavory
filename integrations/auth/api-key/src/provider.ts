import { timingSafeEqual } from "node:crypto";
import { TessarServerError, type AuthProvider } from "@tessar/server";

const INVALID_CONFIGURATION = "InvalidConfiguration";
const AUTHORIZATION_HEADER = "authorization";
const BEARER_PATTERN = /^Bearer ([^\s]+)$/i;
const INVALID_KEY_CHARACTER = /\s|[^\x21-\x7e\x80-\xff]/;
const OPTION_KEYS = ["key", "identity"];
export interface ApiKeyAuthOptions<User extends object> { key: string; identity: User }
export class ApiKeyAuth<User extends object> implements AuthProvider<User> {
  private readonly key: Buffer;
  private readonly identity: User;
  constructor(options: ApiKeyAuthOptions<User>) {
    if (Object.keys(options ?? {}).some(key => !OPTION_KEYS.includes(key)))
      throw new TessarServerError(INVALID_CONFIGURATION, "Unexpected configuration fields");
    const { key, identity } = options ?? {};
    if (typeof key !== "string" || !key || INVALID_KEY_CHARACTER.test(key) ||
      !identity || typeof identity !== "object" || Array.isArray(identity))
      throw new TessarServerError(INVALID_CONFIGURATION, "A nonempty, header-safe API key and identity object are required");
    this.key = Buffer.from(key);
    this.identity = structuredClone(identity);
  }
  async authenticate(request: Request): Promise<User | null> {
    const token = BEARER_PATTERN.exec(request.headers.get(AUTHORIZATION_HEADER) ?? "")?.[1];
    if (!token) return null;
    const value = Buffer.from(token);
    return value.length === this.key.length && timingSafeEqual(value, this.key) ? structuredClone(this.identity) : null;
  }
}
