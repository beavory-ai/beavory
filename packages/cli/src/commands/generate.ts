import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { componentFile, type ScaffoldMetadata } from "../scaffolding/templates.js";
import { validateName, writeProjectFile } from "../scaffolding/files.js";
import { CLI_ERROR_CODE, BeavoryCLIError } from "../errors.js";

const GRAPH_KIND = "graph";

export async function runGenerate(kind: string, name: string | undefined, options: { type?: string; event?: string },
  { cwd, metadata, print }: { cwd: string; metadata: ScaffoldMetadata; print: (message: string) => void },
): Promise<void> {
  validateName(name);
  const file = componentFile(kind, name, options, metadata);
  try {
    JSON.parse(await readFile(join(cwd, "package.json"), "utf8"));
  } catch (cause) {
    throw new BeavoryCLIError(CLI_ERROR_CODE.INVALID_PROJECT, "Run generators from a project root containing a valid package.json.", { cause });
  }
  await writeProjectFile(cwd, file.path, file.content);
  if (kind === GRAPH_KIND) {
    // The CLI never adds packages or edits existing files: it says what to do instead.
    const variableName = name!.replace(/-([a-z0-9])/g, (_, letter: string) => letter.toUpperCase());
    print([
      `Created ${file.path}.`,
      "Install @beavory/graph: npm install @beavory/graph",
      `Then register it in src/index.ts with a store: new Beavory({ agents: [...], graphs: [{ graph: ${variableName}Graph, store: new MemoryGraphStore() }] }) (MemoryGraphStore from @beavory/graph; use a database graph store to keep runs)`,
    ].join("\n"));
    return;
  }
  print(`Created ${file.path}. Import and use it in your project.`);
}
