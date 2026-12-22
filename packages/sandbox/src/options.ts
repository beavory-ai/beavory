import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep, type PlatformPath } from "node:path";
import { domainToASCII } from "node:url";
import { invalidConfiguration } from "./errors.js";

/** Hidden from commands in every sandbox, in addition to `denyRead`. */
export const DEFAULT_DENY_READ = ["~/.ssh", "~/.aws", "~/.gnupg", "~/.config/gcloud", "~/.kube", "~/.docker", "~/.npmrc", "~/.netrc", "~/.config/gh", "~/.git-credentials"];
const ENV_FILE_PREFIX = ".env";
const GIT_DIRECTORY = ".git";
// The host's git runs code these name (hooks; core.fsmonitor, core.hooksPath and filters in config; attributes in info).
const GIT_PROTECTED = ["hooks", "config", "info"];
const WILDCARD_PREFIX = "*.";
// Labels as the proxy can see them in a URL's host name, which keeps underscores.
const DOMAIN_LABEL = /^(?!-)[a-z0-9_-]{1,63}(?<!-)$/;
// The URL host parser stops at these, so an entry holding one would silently lose the rest.
const URL_DELIMITERS = /[/\\?#]/;
const IPV6 = 6;
// A shell's exec reads a program name starting with this as an option.
const OPTION_PREFIX = "-";
const MAX_DOMAIN_LENGTH = 253;

export function stringList(value: unknown, name: string): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim() || item.includes("\0")))
    invalidConfiguration(`sandbox.${name} must be a list of non-empty strings`);
  return value;
}

/**
 * `stringList` of host names, optionally starting with `*.` to match subdomains, or IP addresses, normalised as the
 * proxy sees a request's host: lowercased, Unicode names in punycode (`xn--`), IPv4 shorthand dotted, IPv6 in brackets.
 */
export function domainList(value: unknown, name: string): readonly string[] {
  return stringList(value, name).map((entry) => {
    const wildcard = entry.startsWith(WILDCARD_PREFIX);
    const raw = wildcard ? entry.slice(WILDCARD_PREFIX.length) : entry;
    const host = URL_DELIMITERS.test(raw) ? "" : domainToASCII(isIP(raw) === IPV6 ? `[${raw}]` : raw);
    const address = host.startsWith("[") || isIP(host) !== 0;
    // A wildcard over an address would match names the URL parser rejects, so nothing.
    const valid = address ? !wildcard : host.length <= MAX_DOMAIN_LENGTH && host.split(".").every((label) => DOMAIN_LABEL.test(label));
    if (!valid) invalidConfiguration(`sandbox.${name} entry ${JSON.stringify(entry)} must be a host name, optionally starting with *., or an IP address`);
    return wildcard ? `${WILDCARD_PREFIX}${host}` : host;
  });
}

/** InvalidConfiguration unless `file` is a non-empty program name that a shell's `exec` will not read as an option. */
export function checkProgram(file: string): void {
  if (typeof file !== "string" || !file || file.startsWith(OPTION_PREFIX))
    invalidConfiguration("spawn needs a program name that is not empty and does not start with -");
}

/** InvalidConfiguration unless `hostDirectory`, the host path of the `cwd` a command was given, is an existing directory. */
export function checkDirectory(hostDirectory: string, cwd: string | undefined): void {
  if (cwd !== undefined && !statSync(hostDirectory, { throwIfNoEntry: false })?.isDirectory())
    invalidConfiguration(`spawn cwd ${cwd} must be an existing directory`);
}

/** The absolute directory for `cwd` (relative to root, or absolute inside it); InvalidConfiguration when it is not a string or leaves root. */
export function commandDirectory(root: string, cwd: string | undefined, path: PlatformPath): string {
  if (cwd === undefined) return root;
  if (typeof cwd !== "string") invalidConfiguration("spawn cwd must be a string");
  const directory = path.resolve(root, cwd);
  const inner = path.relative(root, directory);
  if (inner === ".." || inner.startsWith(`..${path.sep}`) || path.isAbsolute(inner)) invalidConfiguration(`spawn cwd ${cwd} must be inside root`);
  return directory;
}

/** The denied paths that exist now, resolved on the host (see `hostPaths`), plus every `.env*` entry at the top of root. */
export function hiddenPaths(root: string, denyRead: readonly string[]): { path: string; directory: boolean }[] {
  const paths = [...denyRead];
  for (const name of readdirSync(root)) if (name.startsWith(ENV_FILE_PREFIX)) paths.push(join(root, name));
  return hostPaths(root, paths);
}

/** The paths that exist now, resolved on the host: `~` is the home directory, relative paths start at root, symbolic links are followed. */
export function hostPaths(root: string, paths: readonly string[]): { path: string; directory: boolean }[] {
  return paths.map((path) => path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : resolve(root, path))
    .filter((path) => existsSync(path)).map((path) => {
      const real = realpathSync(path);
      return { path: real, directory: statSync(real).isDirectory() };
    });
}

/**
 * Git metadata in root that commands must not change, as the host resolves it now: `pinned` is the `.git` directory,
 * kept writable but mounted in place so commands cannot swap it for their own; `readOnly` holds its hooks, config and
 * info, or a `.git` file (which names the git directory). Empty when `.git` is missing or resolves outside root.
 */
export function gitMetadata(root: string): { pinned: string[]; readOnly: { path: string; directory: boolean }[] } {
  const [git] = hostPaths(root, [GIT_DIRECTORY]);
  const inner = git && relative(root, git.path);
  if (!git || !inner || inner === ".." || inner.startsWith(`..${sep}`) || isAbsolute(inner)) return { pinned: [], readOnly: [] };
  return git.directory ? { pinned: [git.path], readOnly: hostPaths(git.path, GIT_PROTECTED) } : { pinned: [], readOnly: [git] };
}
