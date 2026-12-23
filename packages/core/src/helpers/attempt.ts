/**
 * `action()`, or `fallback` when it throws. For reading values core did not create (thrown errors, rejections): a
 * revoked Proxy or a throwing getter must not replace the real error in a catch block, or reject a handler.
 */
export function attempt<T>(action: () => T, fallback: T): T {
  try {
    return action();
  } catch {
    return fallback;
  }
}

/** `value[key]`, or undefined when reading it throws, as if it were missing. */
export function read(value: unknown, key: string): unknown {
  return attempt(() => (value === null || value === undefined ? undefined : (value as Record<string, unknown>)[key]), undefined);
}
