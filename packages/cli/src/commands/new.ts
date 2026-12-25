import { lstat, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { projectFiles, type ScaffoldMetadata } from "../scaffolding/templates.js";
import type { ProjectOptions } from "../scaffolding/project-options.js";
import { validateName, writeProjectFile } from "../scaffolding/files.js";
import { CLI_ERROR_CODE, BeavoryCLIError } from "../errors.js";

export async function runNew(name: string | undefined, { cwd, metadata, print, chooseProject }: {
  cwd: string;
  metadata: ScaffoldMetadata;
  print: (message: string) => void;
  chooseProject: (name: string) => Promise<ProjectOptions | null>;
}): Promise<void> {
  validateName(name);
  const target = join(cwd, name);
  const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (existing) throw new BeavoryCLIError(CLI_ERROR_CODE.TARGET_EXISTS, `Target already exists: ${name}`);
  const options = await chooseProject(name);
  if (!options) {
    print("Project creation cancelled.");
    return;
  }
  const files = projectFiles(name, metadata, options);
  await mkdir(target);
  try {
    for (const [path, content] of Object.entries(files)) await writeProjectFile(target, path, content);
  } catch (error) {
    // The target was created above, so a failed scaffold leaves nothing behind and can be rerun.
    await rm(target, { recursive: true, force: true });
    throw error;
  }
  print(`Created ${name}.\n\n  cd ${name}\n  npm install\n\nCopy .env.example to .env and fill in the model and selected backend settings.\nThen run: npm start -- "Hello!"`);
}
