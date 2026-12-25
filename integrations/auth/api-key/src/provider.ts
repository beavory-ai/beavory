import { createHash, timingSafeEqual } from "node:crypto";
import { BeavoryServerError, type AuthProvider } from "@beavory/server";

const INVALID_CONFIGURATION = "InvalidConfiguration";
const AUTHORIZATION_HEADER = "authorization";
const BEARER_PATTERN = /^Bearer ([^\s]+)$/i;
const INVALID_KEY_CHARACTER = /\s|[^\x21-\x7e\x80-\xff]/;
const OPTION_KEYS = ["key", "identity"];
const MIN_KEY_BYTES = 32;
const KEY_DIGEST = "sha256";
// Comparing fixed-size digests keeps the comparison constant-time without revealing the key length.
const digest = (value: string) => createHash(KEY_DIGEST).update(value).digest();
export interface ApiKeyAuthOptions<User extends object> { key: string; identity: User }
export class ApiKeyAuth<User extends object> implements AuthProvider<User> {
  private readonly key: Buffer;
  private readonly identity: User;
  constructor(options: ApiKeyAuthOptions<User>) {
    if (Object.keys(options ?? {}).some(key => !OPTION_KEYS.includes(key)))
      throw new BeavoryServerError(INVALID_CONFIGURATION, "Unexpected configuration fields");
    const { key, identity } = options ?? {};
    if (typeof key !== "string" || Buffer.byteLength(key) < MIN_KEY_BYTES || INVALID_KEY_CHARACTER.test(key) ||
      !identity || typeof identity !== "object" || Array.isArray(identity))
      throw new BeavoryServerError(INVALID_CONFIGURATION, `API key must be at least ${MIN_KEY_BYTES} bytes, header-safe, with an identity object`);
    this.key = digest(key);
    this.identity = identity;
  }
  async authenticate(request: Request): Promise<User | null> {
    const token = BEARER_PATTERN.exec(request.headers.get(AUTHORIZATION_HEADER) ?? "")?.[1];
    if (!token) return null;
    return timingSafeEqual(digest(token), this.key) ? this.identity : null;
  }
}
