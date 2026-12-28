import { accessSync, constants as fileConstants, existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import * as nodePath from "node:path";
import { domainToASCII, domainToUnicode } from "node:url";
import { invalidConfiguration, BeavorySandboxError } from "./errors.js";
import { ANY_HOST } from "./proxy.js";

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
const IPV4 = 4;
const IPV6 = 6;
// A shell's exec reads a program name starting with this as an option.
const OPTION_PREFIX = "-";
const MAX_DOMAIN_LENGTH = 253;
/** What the file system answers for a path the process may not look up or enter. */
export const PERMISSION_ERRORS = ["EACCES", "EPERM"];

export function stringList(value: unknown, name: string): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim() || item.includes("\0")))
    invalidConfiguration(`sandbox.${name} must be a list of non-empty strings`);
  return value;
}

/**
 * `stringList` of host names, optionally starting with `*.` to match subdomains, or IP addresses, normalised as the
 * proxy sees a request's host: lowercased, Unicode names in punycode (`xn--`), IPv6 in brackets. Entries the proxy
 * would read as another host are rejected: a name must read back as written (no `%`, whitespace, dropped or mapped
 * characters such as fullwidth letters or ideographic dots), IPv4 must be a dotted quad and IPv6 a valid literal.
 * `*` is kept with `anyHost` only.
 */
export function domainList(value: unknown, name: string, anyHost = false): readonly string[] {
  return stringList(value, name).map((entry, index) => {
    if (anyHost && entry === ANY_HOST) return entry;
    const wildcard = entry.startsWith(WILDCARD_PREFIX);
    const raw = wildcard ? entry.slice(WILDCARD_PREFIX.length) : entry;
    const host = URL_DELIMITERS.test(raw) ? "" : domainToASCII(isIP(raw) === IPV6 ? `[${raw}]` : raw);
    const address = host.startsWith("[") || isIP(host) !== 0;
    const literal = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
    // The parser decodes `%`, drops whitespace and some format characters, and maps others (fullwidth letters,
    // ideographic dots, ligatures), so a name is kept only when it reads back as written: as given, or as its Unicode
    // form, composed (NFC): a decomposed ü is the same host. A wildcard over an address would match names the URL
    // parser rejects, so nothing. IPv4 only as a dotted quad: the parser also reads shorthand (0, 1.2.3, 0x7f.1,
    // leading zeros), which would silently allow another address.
    const lower = raw.normalize("NFC").toLowerCase();
    const valid = address
      ? !wildcard && (isIP(host) === IPV4 ? host === raw : isIP(literal) === IPV6)
      : (host === lower || domainToUnicode(host) === lower)
      && host.length <= MAX_DOMAIN_LENGTH && host.split(".").every((label) => DOMAIN_LABEL.test(label));
    if (!valid) invalidConfiguration(`sandbox.${name}[${index}] must be a host name as the proxy reads it, optionally starting with *., or an IP address (IPv4 as a dotted quad)`);
    return wildcard ? `${WILDCARD_PREFIX}${host}` : host;
  });
}

/** The hosts commands may and may not reach, as the proxy matches them. */
export function domainRules(allowedDomains: unknown, deniedDomains: unknown): { allowed: readonly string[]; denied: readonly string[] } {
  const allowed = domainList(allowedDomains, "allowedDomains", true), denied = domainList(deniedDomains, "deniedDomains");
  if (allowedDomains === undefined && denied.length)
    invalidConfiguration(`sandbox.deniedDomains only narrows allowedDomains, and commands have no network without it; add allowedDomains: ["${ANY_HOST}"] to open every other public host`);
  return { allowed, denied };
}

/** InvalidConfiguration unless `file` is a non-empty program name that a shell's `exec` will not read as an option. */
export function checkProgram(file: string): void {
  if (typeof file !== "string" || !file || file.startsWith(OPTION_PREFIX))
    invalidConfiguration("spawn needs a program name that is not empty and does not start with -");
}

/** Whether `path` is `root` or inside it, compared as written (resolve links first). */
export function isInside(root: string, path: string, api: nodePath.PlatformPath = nodePath): boolean {
  const inner = api.relative(root, path);
  return inner !== ".." && !inner.startsWith(`..${api.sep}`) && !api.isAbsolute(inner);
}

/**
 * InvalidConfiguration unless `directory`, the `cwd` a command was given as resolved by `commandDirectory`, is an
 * existing directory the commands can enter whose real path (links followed) stays inside `root`, itself a real path.
 */
export function checkDirectory(root: string, directory: string, cwd: string | undefined): void {
  if (cwd === undefined) return;
  let real: string;
  try {
    real = realpathSync(directory);
    if (!statSync(real).isDirectory()) invalidConfiguration(`spawn cwd ${cwd} must be an existing directory`);
    accessSync(real, fileConstants.X_OK);
  } catch (error) {
    if (error instanceof BeavorySandboxError) throw error;
    if (PERMISSION_ERRORS.includes((error as NodeJS.ErrnoException).code ?? ""))
      invalidConfiguration(`spawn cwd ${cwd} must be a directory commands can enter`, error);
    invalidConfiguration(`spawn cwd ${cwd} must be an existing directory`, error);
  }
  if (!isInside(root, real)) invalidConfiguration(`spawn cwd ${cwd} must be inside root`);
}

/** The absolute directory for `cwd` (relative to root, or absolute inside it); InvalidConfiguration when it is not a string or leaves root. */
export function commandDirectory(root: string, cwd: string | undefined, path: nodePath.PlatformPath = nodePath): string {
  if (cwd === undefined) return root;
  if (typeof cwd !== "string") invalidConfiguration("spawn cwd must be a string");
  const directory = path.resolve(root, cwd);
  if (!isInside(root, directory, path)) invalidConfiguration(`spawn cwd ${cwd} must be inside root`);
  return directory;
}

/** The denied paths that exist now, resolved on the host (see `hostPaths`), plus every `.env*` entry at the top of root. */
export function hiddenPaths(root: string, denyRead: readonly string[]): { path: string; directory: boolean }[] {
  const paths = [...denyRead];
  for (const name of readdirSync(root)) if (name.startsWith(ENV_FILE_PREFIX)) paths.push(nodePath.join(root, name));
  return hostPaths(root, paths);
}

/** The paths that exist now, resolved on the host: `~` is the home directory, relative paths start at root, symbolic links are followed. */
export function hostPaths(root: string, paths: readonly string[]): { path: string; directory: boolean }[] {
  return paths.map((path) => path === "~" || path.startsWith("~/") ? nodePath.join(homedir(), path.slice(1)) : nodePath.resolve(root, path))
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
  if (!git || git.path === root || !isInside(root, git.path)) return { pinned: [], readOnly: [] };
  return git.directory ? { pinned: [git.path], readOnly: hostPaths(git.path, GIT_PROTECTED) } : { pinned: [], readOnly: [git] };
}

export function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0) invalidConfiguration(`sandbox.${name} must be a positive integer`);
  return value;
}

export function nonEmptyString(value: string | undefined, fallback: string, name: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !value.trim()) invalidConfiguration(`sandbox.${name} must be a non-empty string`);
  return value;
}
