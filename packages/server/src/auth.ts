import type { Scope } from "@tessar/core";

/** Turns a request into a user, an object, or null when it does not authenticate. */
export interface AuthProvider<User extends object = object> {
  authenticate(request: Request): User | null | Promise<User | null>;
}
export interface AuthorizationContext<User> {
  readonly user: User;
  readonly request: Request;
}
export interface AuthOptions<User extends object = object> {
  provider: AuthProvider<User>;
  // Methods, so a Tessar without auth (User never) still passes where any Tessar is taken.
  authorize?(context: AuthorizationContext<User>): boolean | Promise<boolean>;
  scope?(user: User): Scope | Promise<Scope>;
}
