/** How much of a client's key, property name or `$ref` an error message repeats. */
const MAX_ECHOED_CHARS = 64;

/** Client text as an error message repeats it: cut to `MAX_ECHOED_CHARS`. */
export const echo = (text: string) => text.length > MAX_ECHOED_CHARS ? text.slice(0, MAX_ECHOED_CHARS) + "…" : text;
