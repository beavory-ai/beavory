import { dirname } from "node:path";
import { pathKey, targetKey, workspaceRoot, workspaceTarget, type WorkspaceRoot } from "./confine.js";
import { FILE_ERROR, fail, toFailure, type Check } from "./failure.js";
import { publish, type PendingWrite } from "./publish.js";
import { BOM, readExisting } from "./text.js";

const BEGIN = "*** Begin Patch";
const END = "*** End Patch";
const ADD = "*** Add File: ";
const UPDATE = "*** Update File: ";
const HUNK = "@@";
const CONTEXT = " ";
const REMOVE = "-";
const INSERT = "+";
const LF = "\n";
const CRLF = "\r\n";

interface Hunk {
  edits: [prefix: string, text: string][];
  before: string[];
}

export type Change =
  | { path: string; text: string; hunks?: undefined }
  | { path: string; hunks: Hunk[] };

interface Line {
  text: string;
  ending: string;
  added: boolean;
}

function invalidPatch(message: string): never {
  fail(FILE_ERROR.INVALID_PATCH, message);
}

/** Parses a patch whose lines are split only on "\n". */
export function parse(patch: string): Change[] {
  const lines = patch.split(LF);
  if (lines.at(-1) === "") lines.pop();
  if (lines.length < 3 || lines[0] !== BEGIN || lines.at(-1) !== END)
    invalidPatch("Expected a patch with begin and end markers and at least one file");
  lines.pop();
  let index = 1;
  const changes: Change[] = [];
  while (index < lines.length) {
    const header = lines[index++]!;
    if (header.startsWith(ADD)) {
      let text = "";
      for (; lines[index]?.startsWith(INSERT); index++) text += lines[index]!.slice(INSERT.length) + LF;
      changes.push({ path: header.slice(ADD.length), text });
    } else if (header.startsWith(UPDATE)) {
      const hunks: Hunk[] = [];
      while (lines[index] === HUNK) {
        index++;
        const edits: Hunk["edits"] = [];
        const before: string[] = [];
        // Models often drop the space on empty context lines; keep them only between hunk lines.
        let blanks = 0;
        for (let line = lines[index]; line !== undefined; line = lines[++index]) {
          if (line === "") {
            blanks++;
            continue;
          }
          const prefix = line[0]!;
          if (prefix !== CONTEXT && prefix !== REMOVE && prefix !== INSERT) break;
          for (; blanks; blanks--) {
            edits.push([CONTEXT, ""]);
            before.push("");
          }
          const text = line.slice(1);
          edits.push([prefix, text]);
          if (prefix !== INSERT) before.push(text);
        }
        if (!edits.some(([prefix]) => prefix !== CONTEXT)) invalidPatch("Hunk requires an addition or removal");
        hunks.push({ edits, before });
      }
      if (!hunks.length) invalidPatch("Update requires an @@ hunk");
      changes.push({ path: header.slice(UPDATE.length), hunks });
    } else {
      invalidPatch(`Expected an Add File or Update File directive at line ${index}`);
    }
  }
  return changes;
}

/** Applies hunks to the original text, keeping its BOM and each line's ending. */
export function updateText(original: string, hunks: readonly Hunk[], path: string): string {
  const text = original.startsWith(BOM) ? original.slice(BOM.length) : original;
  const lines: Line[] = [];
  for (let start = 0; start < text.length;) {
    const newline = text.indexOf(LF, start);
    const end = newline === -1 ? text.length : newline + 1;
    const line = text.slice(start, end);
    const ending = line.endsWith(CRLF) ? CRLF : line.endsWith(LF) ? LF : "";
    lines.push({ text: line.slice(0, line.length - ending.length), ending, added: false });
    start = end;
  }
  const defaultEnding = lines.find(({ ending }) => ending)?.ending ?? LF;
  const finalEnding = lines.at(-1)?.ending ?? defaultEnding;
  const result: Line[] = [];
  let cursor = 0;
  for (const hunk of hunks) {
    let matched: number | undefined;
    if (!hunk.before.length) {
      if (!lines.length && !result.length) matched = 0;
    } else {
      for (let start = cursor; start + hunk.before.length <= lines.length; start++) {
        if (!hunk.before.every((text, offset) => lines[start + offset]!.text === text)) continue;
        if (matched !== undefined) invalidPatch(`Patch context is ambiguous: ${path}`);
        matched = start;
      }
    }
    if (matched === undefined) invalidPatch(`Patch context was not found: ${path}`);
    // A loop, not push(...): spreading a large file's lines into one call overflows the stack.
    for (let index = cursor; index < matched; index++) result.push(lines[index]!);
    cursor = matched;
    const ending = lines[matched]?.ending || defaultEnding;
    for (const [prefix, text] of hunk.edits) {
      if (prefix === INSERT) {
        result.push({ text, ending, added: true });
      } else {
        if (prefix === CONTEXT) result.push(lines[cursor]!);
        cursor++;
      }
    }
  }
  for (let index = cursor; index < lines.length; index++) result.push(lines[index]!);
  let output = original.startsWith(BOM) ? BOM : "";
  result.forEach((line, index) => {
    output += line.text;
    if (index + 1 === result.length) output += line.added ? finalEnding : line.ending;
    else output += line.ending || defaultEnding;
  });
  return output;
}

function normalizePatch(patch: string): string {
  if (patch.includes("\0")) invalidPatch("Patch must be UTF-8 text");
  return patch.replaceAll(CRLF, LF);
}

function twice(path: string): never {
  invalidPatch(`Patch contains the same file twice: ${path}`);
}

/** Checks every change before publishing any file, then publishes them in order. */
export async function applyPatch(root: WorkspaceRoot, patch: string, check: Check): Promise<string[]> {
  check();
  const changes = parse(normalizePatch(patch));
  const workspace = await workspaceRoot(root);
  const targets = new Set<string>();
  const writes: PendingWrite[] = [];
  for (const change of changes) {
    check();
    const target = await workspaceTarget(workspace, change.path);
    const key = await targetKey(target);
    if (targets.has(key)) twice(target.path);
    targets.add(key);
    if (change.hunks === undefined) {
      if (target.metadata) invalidPatch(`File already exists: ${target.path}`);
      writes.push({ path: target.path, target: target.location, text: change.text, files: root.files });
    } else {
      const { text, mode } = await readExisting(target, FILE_ERROR.INVALID_PATCH);
      writes.push({ path: target.path, target: target.location, text: updateText(text, change.hunks, target.path), mode, files: root.files });
    }
  }
  const remote = root.files !== undefined;
  const rootKey = pathKey(workspace.path, remote);
  for (const write of writes) {
    for (let parent = dirname(write.target); ; parent = dirname(parent)) {
      const key = pathKey(parent, remote);
      if (key === rootKey) break;
      if (targets.has(key)) invalidPatch(`Patch targets a file and its child: ${write.path}`);
      if (dirname(parent) === parent) break;
    }
  }
  const paths: string[] = [];
  for (const write of writes) {
    try {
      await publish(write, paths, check);
    } catch (error) {
      if (!paths.length) throw error;
      throw toFailure(error).partial(paths);
    }
  }
  return paths;
}

/** The paths a patch would write, when each names a regular file or nothing. */
export async function findPatchTargets(root: WorkspaceRoot, patch: string): Promise<string[]> {
  const changes = parse(normalizePatch(patch));
  const workspace = await workspaceRoot(root);
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const change of changes) {
    const target = await workspaceTarget(workspace, change.path);
    if (target.metadata && !target.metadata.isFile()) fail(FILE_ERROR.INVALID_PATH, `Expected a regular file: ${target.path}`);
    const key = await targetKey(target);
    if (seen.has(key)) twice(target.path);
    seen.add(key);
    paths.push(target.path);
  }
  return paths;
}
