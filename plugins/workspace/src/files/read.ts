import { open, type FileHandle } from "node:fs/promises";
import type { SandboxFiles } from "@beavory/sandbox";
import { regularFile, workspaceRoot, workspaceTarget, type WorkspaceRoot } from "./confine.js";
import { remoteChunks } from "./remote.js";
import { FILE_ERROR, FileFailure, fail, type Check } from "./failure.js";
import { decodeText } from "./text.js";

const MAX_PAGE_BYTES = 50 * 1024;
const READ_BUFFER_BYTES = 8 * 1024;
const PDF_HEADER = Buffer.from("%PDF-");
const MAX_CURSORS = 256;
const NEWLINE = 0x0a;

export interface Page {
  text: string;
  nextLine: number | null;
  /** Bytes from the reader's start to the start of `nextLine`. */
  nextOffset: number;
}

/** Where the last page of a file stopped, so the next page seeks instead of rescanning the prefix. */
interface Cursor {
  stamp: string;
  line: number;
  offset: number;
}

// shortcut: a rewrite that keeps the size and modification time reuses a stale offset; add a content hash if that matters.
const hostCursors = new Map<string, Cursor>();
// Each sandbox has its own disk, with the same paths as others.
const remoteCursors = new WeakMap<SandboxFiles, Map<string, Cursor>>();

function cursorsOf(files: SandboxFiles | undefined): Map<string, Cursor> {
  if (!files) return hostCursors;
  let cursors = remoteCursors.get(files);
  if (!cursors) remoteCursors.set(files, cursors = new Map());
  return cursors;
}

async function* fileChunks(file: FileHandle, position: number): AsyncGenerator<Uint8Array> {
  const buffer = Buffer.allocUnsafe(READ_BUFFER_BYTES);
  for (; ;) {
    const { bytesRead } = await file.read(buffer, 0, READ_BUFFER_BYTES, position);
    if (!bytesRead) return;
    position += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

/** Reads up to `limit` complete lines from `startLine`, given chunks that begin at `firstLine`. */
export async function readPage(
  chunks: AsyncIterator<Uint8Array>,
  firstLine: number,
  startLine: number,
  limit: number,
  path: string,
  check: Check,
): Promise<Page> {
  const invalidText = () => new FileFailure(FILE_ERROR.INVALID_READ, `Expected a UTF-8 text file: ${path}`);
  const bytes = Buffer.allocUnsafe(MAX_PAGE_BYTES);
  let firstChunk = firstLine === 1;
  let line = firstLine;
  let consumed = 0;
  let lineStart = 0;
  let length = 0;
  let completeBytes = 0;
  let next: { line: number; offset: number } | undefined;
  page: for (; ;) {
    check();
    const { value: chunk, done } = await chunks.next();
    if (done) break;
    if (firstChunk && PDF_HEADER.every((byte, index) => chunk[index] === byte)) throw invalidText();
    firstChunk = false;
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(NEWLINE, offset);
      const end = newline === -1 ? chunk.length : newline + 1;
      if (line >= startLine) {
        if (line - startLine >= limit) {
          next = { line, offset: lineStart };
          break page;
        }
        if (length + end - offset > MAX_PAGE_BYTES) {
          if (completeBytes === 0)
            fail(FILE_ERROR.INVALID_READ, `Line ${line} exceeds ${MAX_PAGE_BYTES} bytes: ${path}`);
          length = completeBytes;
          next = { line, offset: lineStart };
          break page;
        }
        bytes.set(chunk.subarray(offset, end), length);
        length += end - offset;
      }
      if (newline !== -1) {
        line++;
        lineStart = consumed + end;
        completeBytes = length;
      }
      offset = end;
    }
    consumed += chunk.length;
  }
  check();
  const text = decodeText(bytes.subarray(0, length));
  if (text === undefined) throw invalidText();
  return { text, nextLine: next?.line ?? null, nextOffset: next?.offset ?? 0 };
}

export async function readFile(
  root: WorkspaceRoot,
  path: string,
  startLine: number,
  limit: number,
  check: Check,
): Promise<{ text: string; nextLine: number | null }> {
  check();
  if (startLine < 1 || limit < 1) fail(FILE_ERROR.INVALID_READ, "startLine and limit must be positive");
  const target = await workspaceTarget(await workspaceRoot(root), path);
  regularFile(target);
  const cursors = cursorsOf(target.remote?.files);
  const pageOf = async (stamp: string, chunks: (offset: number) => AsyncIterator<Uint8Array>) => {
    const cursor = cursors.get(target.location);
    const resume = cursor && cursor.stamp === stamp && cursor.line <= startLine ? cursor : { stamp, line: 1, offset: 0 };
    const page = await readPage(chunks(resume.offset), resume.line, startLine, limit, target.path, check);
    if (page.nextLine !== null) {
      if (cursors.size >= MAX_CURSORS) cursors.clear();
      cursors.set(target.location, { stamp, line: page.nextLine, offset: resume.offset + page.nextOffset });
    }
    return { text: page.text, nextLine: page.nextLine };
  };
  if (target.remote) {
    const { files, stamp } = target.remote;
    return pageOf(stamp, (offset) => remoteChunks(files, target.location, offset));
  }
  const file = await open(target.location);
  try {
    const { size, mtimeNs } = await file.stat({ bigint: true });
    return await pageOf(`${size}:${mtimeNs}`, (offset) => fileChunks(file, offset));
  } finally {
    await file.close();
  }
}
