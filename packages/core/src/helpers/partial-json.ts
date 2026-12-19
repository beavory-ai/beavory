import type { JsonValue } from "./json.js";

const MAX_DEPTH = 256;
const WHITESPACE = " \t\n\r";
const UNICODE_ESCAPE = "u";
const UNICODE_DIGITS = 4;
const HEX_DIGITS = /^[0-9a-fA-F]+$/;
const LITERAL_CHAR = /[-+.\w]/;
const NUMBER = /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/;
const LITERALS: Readonly<Record<string, JsonValue>> = {
  true: true,
  false: false,
  null: null,
};
const ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

/**
 * Parses the value a possibly truncated JSON object or array describes so far:
 * open strings, arrays and objects are closed; an incomplete key, a dangling
 * `:` or `,` and an incomplete literal are dropped. Returns `undefined` when
 * the text is not a JSON object or array (or nothing is parseable yet).
 * Never throws.
 */
export function parsePartialJson(text: string): JsonValue | undefined {
  let i = 0;
  // Set once the text ends or turns malformed; everything still open is closed.
  let stopped = false;
  let depth = 0;

  const skipSpace = (): void => {
    while (i < text.length && WHITESPACE.includes(text[i]!)) i++;
  };

  const string = (): string => {
    i++;
    let out = "";
    while (i < text.length) {
      const c = text[i]!;
      if (c === '"') {
        i++;
        return out;
      }
      if (c !== "\\") {
        out += c;
        i++;
        continue;
      }
      const e = text[i + 1];
      if (e === undefined) break;
      if (e === UNICODE_ESCAPE) {
        const hex = text.slice(i + 2, i + 2 + UNICODE_DIGITS);
        if (hex.length < UNICODE_DIGITS) break;
        if (!HEX_DIGITS.test(hex)) return malformed(out);
        out += String.fromCharCode(parseInt(hex, 16));
        i += 2 + UNICODE_DIGITS;
      } else if (e in ESCAPES) {
        out += ESCAPES[e];
        i += 2;
      } else return malformed(out);
    }
    stopped = true;
    return out;
  };

  const malformed = (out: string): string => {
    stopped = true;
    return out;
  };

  const literal = (): JsonValue | undefined => {
    let end = i;
    while (end < text.length && LITERAL_CHAR.test(text[end]!)) end++;
    const token = text.slice(i, end);
    const value = Object.hasOwn(LITERALS, token)
      ? LITERALS[token]
      : NUMBER.test(token)
        ? Number(token)
        : undefined;
    if (value === undefined || value === Infinity || value === -Infinity)
      return void (stopped = true);
    i = end;
    return value;
  };

  const container = <T>(
    close: string,
    item: (items: T[]) => void,
    build: (items: T[]) => JsonValue,
  ): JsonValue | undefined => {
    if (depth >= MAX_DEPTH) return void (stopped = true);
    depth++;
    i++;
    const items: T[] = [];
    while (!stopped) {
      skipSpace();
      if (i >= text.length) stopped = true;
      else if (text[i] === close) {
        i++;
        break;
      } else {
        item(items);
        if (stopped) break;
        skipSpace();
        if (text[i] === ",") i++;
        else if (text[i] !== close) stopped = true;
      }
    }
    depth--;
    return build(items);
  };

  const value = (): JsonValue | undefined => {
    skipSpace();
    if (text[i] === "{")
      return container<[string, JsonValue]>(
        "}",
        (entries) => {
          if (text[i] !== '"') return void (stopped = true);
          const key = string();
          skipSpace();
          if (stopped || text[i] !== ":") return void (stopped = true);
          i++;
          const v = value();
          if (v !== undefined) entries.push([key, v]);
        },
        (entries) => Object.fromEntries(entries),
      );
    if (text[i] === "[")
      return container<JsonValue>(
        "]",
        (items) => {
          const v = value();
          if (v !== undefined) items.push(v);
        },
        (items) => items,
      );
    if (text[i] === '"') return string();
    return i < text.length ? literal() : void (stopped = true);
  };

  skipSpace();
  return text[i] === "{" || text[i] === "[" ? value() : undefined;
}
