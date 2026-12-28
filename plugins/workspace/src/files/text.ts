import { readFile } from "node:fs/promises";
import { regularFile, type Target } from "./confine.js";
import { fail } from "./failure.js";

export const BOM = "\uFEFF";
/** Rejects invalid UTF-8 and keeps a byte order mark in the text. */
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const PERMISSION_BITS = 0o777;

/** Decodes UTF-8 text without NUL characters, or returns undefined. */
export function decodeText(bytes: Uint8Array): string | undefined {
  let text: string;
  try {
    text = UTF8.decode(bytes);
  } catch {
    return undefined;
  }
  return text.includes("\0") ? undefined : text;
}

/** Reads a text file to rewrite, with the permission bits to give its replacement. */
export async function readExisting(target: Target, code: string): Promise<{ text: string; mode: number }> {
  const metadata = regularFile(target);
  const text = decodeText(await (target.remote ? target.remote.files.read(target.location) : readFile(target.location)));
  if (text === undefined) fail(code, `Cannot edit a non-text file: ${target.path}`);
  return { text, mode: metadata.mode & PERMISSION_BITS };
}
