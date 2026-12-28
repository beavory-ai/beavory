import { sep } from "node:path";
import type { Sandbox } from "@beavory/sandbox";

type SandboxPaths = Pick<Sandbox, "root" | "hostRoot">;

const WINDOWS = process.platform === "win32";
const trailingSeparators = /[\\/]+$/;
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The host root when it differs from the sandbox root, without trailing separators. */
const translatedRoot = ({ root, hostRoot }: SandboxPaths) =>
  hostRoot === undefined || root === hostRoot ? undefined : hostRoot.replace(trailingSeparators, "");

/** Whether `path` is `root` or below it, compared by whole components. */
export function inside(path: string, root: string, separator: string = sep): boolean {
  return path === root || path.startsWith(root.endsWith(separator) ? root : root + separator);
}

/** Maps a path under the sandbox root, as commands see it, to the same file on the host; other paths are unchanged. */
export function toHost(path: string, sandbox: SandboxPaths): string {
  const hostRoot = translatedRoot(sandbox);
  if (hostRoot === undefined) return path;
  const root = sandbox.root.replace(trailingSeparators, "");
  if (!path.startsWith(root)) return path;
  const rest = path.slice(root.length);
  return rest === "" || rest.startsWith("/") ? hostRoot + rest : path;
}

/** Rewrites every host path under hostRoot in `text` (a path or a message) to its sandbox form. */
export function toSandbox(text: string, sandbox: SandboxPaths): string {
  const hostRoot = translatedRoot(sandbox)?.split(/[\\/]/).map(escapeRegExp).join("[\\\\/]");
  if (hostRoot === undefined) return text;
  // Only whole paths: not preceded by a path character and ending at a separator or a non-path character.
  const pattern = new RegExp(`(?<![\\w.\\\\/-])${hostRoot}(?![\\w.-])([\\\\/][^\\s"'\`]*)?`, WINDOWS ? "gi" : "g");
  const root = sandbox.root.replace(trailingSeparators, "");
  return text.replace(pattern, (_match, rest: string | undefined) => root + (rest ?? "").replaceAll("\\", "/"));
}
