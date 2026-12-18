import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { invalidConfiguration } from "./errors.js";

/** Hidden from commands in every sandbox, in addition to `denyRead`. */
export const DEFAULT_DENY_READ = ["~/.ssh", "~/.aws", "~/.gnupg", "~/.config/gcloud", "~/.kube", "~/.docker", "~/.npmrc", "~/.netrc", "~/.config/gh", "~/.git-credentials"];
const ENV_FILE_PREFIX = ".env";

export function stringList(value: unknown, name: string): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim() || item.includes("\0")))
    invalidConfiguration(`sandbox.${name} must be a list of non-empty strings`);
  return value;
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
