import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import type { Tessar } from "@tessar/server";
import { TessarCLIError, CLI_ERROR_CODE } from "../errors.js";

/** Modules resolved from the project, so the CLI uses the project's own installed versions. */
export const PROJECT_MODULE = {
  RUNTIME: "tessar:runtime",
  SELF_HOST: "tessar:self-host",
  GRAPH: "tessar:graph",
} as const;
const PROJECT_SPECIFIER: Record<string, string> = {
  [PROJECT_MODULE.RUNTIME]: "@tessar/server",
  [PROJECT_MODULE.SELF_HOST]: "@tessar/server/self-host",
  [PROJECT_MODULE.GRAPH]: "@tessar/graph",
};

/** The package a CLI module name stands for; own keys only, so names like "constructor" pass through. */
export function projectSpecifier(specifier: string): string | undefined {
  return Object.hasOwn(PROJECT_SPECIFIER, specifier) ? PROJECT_SPECIFIER[specifier] : undefined;
}

export interface Project {
  tessar: Tessar;
  /** Removes the resolve hooks. */
  dispose(): void;
}

/**
 * Resolves the CLI's project module names against the project, and a missing relative `.js` import to its `.ts` source:
 * source projects follow the repository's ESM .js import convention.
 */
export function registerSourceHooks(entry: URL): { deregister(): void } {
  return registerHooks({
    resolve(specifier, context, next) {
      const project = projectSpecifier(specifier);
      if (project) return next(project, { ...context, parentURL: entry.href });
      try { return next(specifier, context); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND" || !context.parentURL || !specifier.startsWith(".") || !specifier.endsWith(".js")) throw error;
        const source = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
        if (!existsSync(source)) throw error;
        return next(source.href, context);
      }
    }
  });
}

/** Registers the resolve hooks, loads `.env`, then imports the default `Tessar` export of `src/index.ts`. */
export async function loadProject(): Promise<Project> {
  const entry = pathToFileURL(resolve("src/index.ts"));
  const hooks = registerSourceHooks(entry);
  try {
    if (existsSync(resolve(".env"))) loadEnvFile(resolve(".env"));
    if (!existsSync(entry)) throw new TessarCLIError(CLI_ERROR_CODE.INVALID_PROJECT, "Expected src/index.ts with a default Tessar export");
    const module = await import(entry.href);
    const { Tessar } = await import(PROJECT_MODULE.RUNTIME);
    if (!(module.default instanceof Tessar)) throw new TessarCLIError(CLI_ERROR_CODE.INVALID_PROJECT, "src/index.ts must default-export a Tessar instance");
    return { tessar: module.default, dispose: () => hooks.deregister() };
  } catch (error) {
    hooks.deregister();
    const missing = error as NodeJS.ErrnoException;
    if (missing.code === "ERR_MODULE_NOT_FOUND" && missing.message.includes("'@tessar/server'"))
      throw new TessarCLIError(CLI_ERROR_CODE.INVALID_PROJECT, "Install @tessar/server: npm install @tessar/server", { cause: error });
    throw error;
  }
}
