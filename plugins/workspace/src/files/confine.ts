import { realpath, type Stats } from "node:fs";
import { lstat, stat } from "node:fs/promises";
import { join, sep, win32 } from "node:path";
import { promisify } from "node:util";
import type { SandboxFiles } from "@beavory/sandbox";
import { inside } from "../paths.js";
import { invalidPath } from "./failure.js";
import { remoteRoot, remoteTarget } from "./remote.js";

const WINDOWS = process.platform === "win32";
const NOT_FOUND = "ENOENT";
const PARENT = "..";
const CURRENT = ".";
/** Uses the operating system's resolver, as Rust's fs::canonicalize did, rather than Node's path walk. */
const canonicalize = promisify(realpath.native);
const RESERVED_CHARACTERS = /[\u0000-\u001f<>"|?*]/;
const RESERVED_NAMES = new Set(["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"]);
const NUMBERED_DEVICE = /^(?:COM|LPT)[1-9\u00b9\u00b2\u00b3]$/;
/** A drive-absolute (`C:/`) or UNC (`//server`) path; `/x` and `C:x` are not absolute on Windows. */
const WINDOWS_ABSOLUTE = /^(?:[A-Za-z]:\/|\/\/)/;

/** Where relative paths start; with `confine`, every path must also resolve inside it. */
export interface WorkspaceRoot {
  path: string;
  confine: boolean;
  /** The disk of a remote sandbox; absent for the host's. */
  files?: SandboxFiles;
}

/** The root resolved through links. */
export type Root = WorkspaceRoot;

export interface Target {
  /** The requested path with `/` separators, as messages show it. */
  path: string;
  location: string;
  metadata?: Pick<Stats, "isFile" | "isSymbolicLink" | "mode">;
  /** On a remote sandbox's disk. */
  remote?: { files: SandboxFiles; /** Changes with the file's content. */ stamp: string };
}

async function inspect(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === NOT_FOUND) return undefined;
    throw error;
  }
}

/** `remote` paths are in a Linux sandbox, whatever the host is. */
export function pathKey(path: string, remote: boolean): string {
  return WINDOWS && !remote ? path.toLowerCase() : path;
}

function reservedWindowsComponent(part: string): boolean {
  if (part.endsWith(".") || part.endsWith(" ") || RESERVED_CHARACTERS.test(part)) return true;
  const stem = part.split(".")[0]!.replace(/\p{White_Space}+$/u, "").replace(/[a-z]+/g, (text) => text.toUpperCase());
  return RESERVED_NAMES.has(stem) || NUMBERED_DEVICE.test(stem);
}

function validPath(path: string): boolean {
  if (!path || path.includes("\0")) return false;
  if (!WINDOWS) return true;
  // Only a drive letter may hold a colon; other colons name alternate data streams.
  if (path.includes(":", WINDOWS_ABSOLUTE.test(path) && path[1] === ":" ? 2 : 0)) return false;
  return !path.split("/").some((part) =>
    part !== "" && part !== CURRENT && part !== PARENT && !part.endsWith(":") && reservedWindowsComponent(part));
}

/**
 * Splits `path`, joined to the root, into a filesystem root and names. POSIX keeps `..` so the
 * filesystem resolves it through links; Windows resolves it by name, as Win32 does.
 */
function components(root: string, path: string): { base: string; names: string[] } {
  if (!WINDOWS) {
    const names = (path.startsWith("/") ? path : `${root}/${path}`).split("/").filter((name) => name && name !== CURRENT);
    return { base: "/", names };
  }
  // An absolute path is used as given, so a final `..` has no file name.
  if (WINDOWS_ABSOLUTE.test(path) && path.split("/").filter((name) => name && name !== CURRENT).at(-1) === PARENT)
    invalidPath("Missing workspace file name");
  const resolved = win32.resolve(root, path);
  const base = win32.parse(resolved).root;
  return { base, names: resolved.slice(base.length).split(win32.sep).filter(Boolean) };
}

export async function workspaceRoot(root: WorkspaceRoot): Promise<Root> {
  if (root.files) return remoteRoot(root, root.files);
  const path = await canonicalize(root.path);
  if (!(await stat(path)).isDirectory()) invalidPath("The workspace root must be a directory");
  return { path, confine: root.confine };
}

/** Resolves the deepest existing ancestor through links, checks it, and appends the missing names. */
async function checkedParent(root: Root, base: string, names: readonly string[], path: string): Promise<string> {
  if (!(await inspect(base + names.join(sep)))) {
    const component = names.at(-1);
    if (component === undefined) invalidPath("Missing workspace ancestor");
    if (component === PARENT) invalidPath("Missing workspace component");
    return join(await checkedParent(root, base, names.slice(0, -1), path), component);
  }
  const location = await canonicalize(base + names.join(sep));
  if (root.confine && !inside(location, root.path)) invalidPath(`Path is outside the workspace: ${path}`);
  if (!(await stat(location)).isDirectory()) invalidPath(`Expected a parent directory: ${path}`);
  return location;
}

export async function workspaceTarget(root: Root, requested: string): Promise<Target> {
  if (root.files) return remoteTarget(root, root.files, requested);
  const path = requested.replaceAll("\\", "/");
  if (!validPath(path)) invalidPath(`Expected a valid path: ${requested}`);
  const { base, names } = components(root.path, path);
  const name = names.pop();
  if (name === undefined) invalidPath("Missing workspace parent");
  if (name === PARENT) invalidPath("Missing workspace file name");
  const location = join(await checkedParent(root, base, names, path), name);
  return { path, location, metadata: await inspect(location) };
}

export function regularFile(target: Target): NonNullable<Target["metadata"]> {
  if (!target.metadata?.isFile()) invalidPath(`Expected an existing regular file: ${target.path}`);
  return target.metadata;
}

/** Identifies the file a target names, so one operation does not touch it twice. */
export async function targetKey(target: Target): Promise<string> {
  // Resolved already, but for the name of a new file.
  if (target.remote) return target.location;
  if (target.metadata && !target.metadata.isSymbolicLink()) return pathKey(await canonicalize(target.location), false);
  return pathKey(target.location, false);
}
