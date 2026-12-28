import { posix } from "node:path";
import type { SandboxFiles } from "@beavory/sandbox";
import { inside } from "../paths.js";
import type { Root, Target, WorkspaceRoot } from "./confine.js";
import { invalidPath } from "./failure.js";

const PARENT = "..";
const CURRENT = ".";
const DIRECTORY = "directory";
const FILE = "file";
// Every read is a round trip, so one covers a full page from a known offset.
const READ_BYTES = 256 * 1024;
const absolute = (names: readonly string[]) => `/${names.join("/")}`;

export async function remoteRoot(root: WorkspaceRoot, files: SandboxFiles): Promise<Root> {
  const info = await files.stat(root.path);
  if (info?.type !== DIRECTORY) invalidPath("The workspace root must be a directory");
  return { ...root, path: info.path };
}

/** The rules of a POSIX host for a path on a remote sandbox's disk, with one call for an existing file without links. */
export async function remoteTarget(root: Root, files: SandboxFiles, requested: string): Promise<Target> {
  const path = requested.replaceAll("\\", "/");
  if (!path || path.includes("\0")) invalidPath(`Expected a valid path: ${requested}`);
  const names = (path.startsWith("/") ? path : `${root.path}/${path}`).split("/").filter((name) => name && name !== CURRENT);
  const name = names.at(-1);
  if (name === undefined) invalidPath("Missing workspace parent");
  if (name === PARENT) invalidPath("Missing workspace file name");
  const checkInside = (location: string) => {
    if (root.confine && !inside(location, root.path, "/")) invalidPath(`Path is outside the workspace: ${path}`);
  };
  const info = await files.stat(absolute(names));
  if (info) {
    checkInside(info.path);
    // stat follows links: the file itself is one when it is not where its parent directory is.
    const linked = info.path !== posix.normalize(absolute(names))
      && info.path !== posix.join((await files.stat(absolute(names.slice(0, -1))))?.path ?? "/", name);
    return {
      path,
      location: info.path,
      // Writing keeps the permissions, so the mode only says that there is a file.
      metadata: { isFile: () => info.type === FILE && !linked, isSymbolicLink: () => linked, mode: 0 },
      remote: { files, stamp: `${info.size}:${info.modified}` },
    };
  }
  for (let count = names.length - 1; ; count--) {
    const parent = await files.stat(absolute(names.slice(0, count)));
    if (parent) {
      checkInside(parent.path);
      if (parent.type !== DIRECTORY) invalidPath(`Expected a parent directory: ${path}`);
      return { path, location: posix.join(parent.path, ...names.slice(count)), remote: { files, stamp: "" } };
    }
    if (!count) invalidPath("Missing workspace ancestor");
    if (names[count - 1] === PARENT) invalidPath("Missing workspace component");
  }
}

export async function* remoteChunks(files: SandboxFiles, path: string, offset: number): AsyncGenerator<Uint8Array> {
  for (; ;) {
    const chunk = await files.read(path, { offset, length: READ_BYTES });
    if (chunk.length) yield chunk;
    if (chunk.length < READ_BYTES) return;
    offset += chunk.length;
  }
}
