import { fail } from "@beavory/core";

export const DISPOSED = "Disposed";

const isPlainObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;

/**
 * A copy of `target` whose methods, and those of its nested plain objects, reject `Disposed` with `message` once
 * `isClosed()` is true. `close` itself is copied unwrapped. Non-function values are copied as they are.
 */
export function guardClosed<T extends object>(target: T, isClosed: () => boolean, message: string): T {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(target))
    copy[key] = key === "close" ? value
      : typeof value === "function" ? async (...args: unknown[]) => {
        if (isClosed()) fail(DISPOSED, message);
        return value.apply(target, args);
      }
        : isPlainObject(value) ? guardClosed(value, isClosed, message)
          : value;
  return copy as T;
}
