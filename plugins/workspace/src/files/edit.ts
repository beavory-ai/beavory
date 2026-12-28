import { workspaceRoot, workspaceTarget, type WorkspaceRoot } from "./confine.js";
import { FILE_ERROR, fail, type Check } from "./failure.js";
import { publish } from "./publish.js";
import { BOM, readExisting } from "./text.js";

export interface Replacement {
  oldText: string;
  newText: string;
}

const LF = "\n";
const CRLF = "\r\n";
const CR = "\r";

function normalizeEndings(text: string): string {
  return text.includes(CR) ? text.replaceAll(CRLF, LF).replaceAll(CR, LF) : text;
}

function firstEnding(text: string): string | undefined {
  const index = text.search(/[\r\n]/);
  if (index === -1) return undefined;
  return text.startsWith(CRLF, index) ? CRLF : text[index] === CR ? CR : LF;
}

/** Applies replacements matched against the original text with LF endings, keeping its BOM and line endings. */
export function replace(original: string, edits: readonly Replacement[], path: string): string {
  const invalidEdit = (message: string): never => fail(FILE_ERROR.INVALID_EDIT, message);
  const source = original.startsWith(BOM) ? original.slice(BOM.length) : original;
  const normalized = normalizeEndings(source);
  // Where normalizing removed each CR of a CRLF, as an offset in the normalized text.
  const removedOffsets: number[] = [];
  for (let index = source.indexOf(CRLF); index !== -1; index = source.indexOf(CRLF, index + CRLF.length))
    removedOffsets.push(index - removedOffsets.length);
  const matches = edits.map(({ oldText, newText }, index) => {
    const number = index + 1;
    if (!oldText || !oldText.isWellFormed() || !newText.isWellFormed() || oldText.includes("\0") || newText.includes("\0"))
      invalidEdit(`Edit ${number} must contain valid text: ${path}`);
    const first = String.fromCodePoint(oldText.codePointAt(0)!);
    const before = normalizeEndings(oldText);
    const after = normalizeEndings(newText);
    const start = normalized.indexOf(before);
    if (start === -1) invalidEdit(`Edit ${number} text was not found: ${path}`);
    if (normalized.includes(before, start + first.length)) invalidEdit(`Edit ${number} text is ambiguous: ${path}`);
    return { start, end: start + before.length, before, after };
  }).sort((left, right) => left.start - right.start);

  let output = original.startsWith(BOM) ? BOM : "";
  const defaultEnding = firstEnding(source) ?? LF;
  let removed = 0;
  const originalOffset = (offset: number) => {
    while (removed < removedOffsets.length && removedOffsets[removed]! < offset) removed++;
    return offset + removed;
  };
  let tail = 0;
  let previousEnd = 0;
  for (const edit of matches) {
    if (edit.start < previousEnd) invalidEdit(`Edits overlap: ${path}`);
    const start = originalOffset(edit.start);
    const end = originalOffset(edit.end);
    const originalText = source.slice(start, end);
    output += source.slice(tail, start);
    output += edit.before === edit.after
      ? originalText
      : edit.after.split(LF).join(firstEnding(originalText) ?? defaultEnding);
    previousEnd = edit.end;
    tail = end;
  }
  output += source.slice(tail);
  if (output === original) invalidEdit(`No changes made: ${path}`);
  return output;
}

export async function editFile(root: WorkspaceRoot, path: string, edits: readonly Replacement[], check: Check): Promise<string[]> {
  check();
  const target = await workspaceTarget(await workspaceRoot(root), path);
  const { text: original, mode } = await readExisting(target, FILE_ERROR.INVALID_EDIT);
  const text = replace(original, edits, target.path);
  const paths: string[] = [];
  await publish({ path: target.path, target: target.location, text, mode, files: target.remote?.files }, paths, check);
  return paths;
}

/** The path of the regular file an edit names, if it exists. */
export async function findEditTarget(root: WorkspaceRoot, path: string): Promise<string[]> {
  const target = await workspaceTarget(await workspaceRoot(root), path);
  return target.metadata?.isFile() ? [target.path] : [];
}
