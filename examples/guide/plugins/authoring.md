---
title: Package and load plugins
description: Ship a plugin as a file or an npm package, let a Node host load and install plugins at startup with PluginManager, and change a plugin without breaking saved work.
---

# Package and load plugins

Most applications build their plugins in code and pass them to the Controller, as in [Plugins and hooks](plugins-and-hooks/index.md). This page is for the other case: a host, such as a CLI, that loads plugins it does not know at build time. You package a plugin as a module whose default export is the plugin instance, and the host loads it with `PluginManager` from `@beavory/core/plugin`.

`PluginManager` finds plugin files in a directory you choose, installs plugin packages from npm into that directory, and imports them so that every plugin shares your host's copy of the Beavory SDK. It returns plain plugin objects: the Controller still runs `setup()` and owns their lifecycle.

## Quickstart

Put a plugin file in a plugin directory. Save this as `.beavory/plugins/greeting.ts`:

```ts
import { type Plugin, type PluginContext } from "@beavory/core";
import { createTool } from "@beavory/core/tool";
import { z } from "zod";

class GreetingPlugin implements Plugin {
  readonly id = "greeting";

  setup(beavory: PluginContext): void {
    beavory.tools.register(createTool({
      name: "greet",
      description: "Greet one person by name.",
      inputSchema: z.object({ name: z.string() }),
      execute: ({ name }) => `Hello, ${name}!`,
    }));
  }
}

export default new GreetingPlugin();
```

Then load the directory from your host. Save this as `host.ts` next to `.beavory/`:

```ts
import { resolve } from "node:path";
import { Agent, Controller } from "@beavory/core";
import { PluginManager } from "@beavory/core/plugin";
import { MockModel } from "@beavory/core/testing";

const manager = new PluginManager({ directory: resolve(".beavory"), hostUrl: import.meta.url });
let controller: Controller | undefined;

try {
  const plugins = await manager.load();
  console.log(plugins.map(plugin => plugin.id)); // [ "greeting" ]

  const agent = new Agent({ id: "host", model: new MockModel([{ text: "Hi!" }]) });
  controller = new Controller({ id: "host", agent, plugins });
  await controller.initialize();
} finally {
  try { await controller?.dispose(); } finally { manager.dispose(); }
}
```

Run `node host.ts`. It prints `[ 'greeting' ]`, and the Agent can now call `greet`.

What happened:

1. `load()` listed `.beavory/plugins/` and found `greeting.ts`. Node ran it directly, stripping the TypeScript types.
2. The plugin's `import ... from "@beavory/core"` resolved to the host's copy of `@beavory/core`, because of `hostUrl`. The plugin has no `node_modules` of its own and needs none.
3. `load()` checked that the default export has an `id` and a `setup()` method and returned it. It did not call `setup()`.
4. `controller.initialize()` called `setup()`, which registered the tool, exactly as for a plugin you pass in code.

Things to know:

- The default export must be a plugin object, not a class. The loader does not call `new`.
- Dispose the manager after the Controller, in a `finally` block, even when loading or `initialize()` fails. `dispose()` removes the import hooks the manager installed; a disposed manager throws on every call.
- Node 24.22.1 or newer runs local `.ts` plugins directly, as long as they use only erasable TypeScript: no enums, no parameter properties, no TSX and no `tsconfig` path aliases. Plugins installed from npm must ship JavaScript.

## When to use PluginManager

| Your situation | Use |
| --- | --- |
| Your application decides its plugins, including servers and most apps | Pass plugin instances in code. No loader is needed. |
| The people running your host choose plugins: a CLI with a plugin folder | `PluginManager` with `load()` |
| Users install plugins by name, like an editor's extensions | `PluginManager` with `install()`, `update()` and `remove()` |
| You need options per installation | Export the plugin class as well, and construct it in code |

`PluginManager` needs Node.js, because it reads the file system, runs npm and installs Node module hooks. Import it only from `@beavory/core/plugin`; the main `@beavory/core` entry does not depend on it, so browser and edge bundles stay free of it.

Loading and installing run the plugin's code with your host's permissions, and npm may run package install scripts. Load only sources you trust.

## Lay out the plugin directory

You choose the directory; `.beavory` is only an example. `load()` reads:

```files
.beavory/
├── plugins/
│   ├── greeting.ts
│   └── audit/
│       ├── index.ts
│       └── format.ts
├── plugins.json
└── npm/
    ├── package.json
    └── node_modules/
```

| Path | What it is |
| --- | --- |
| `plugins/greeting.ts` | A plugin in one file |
| `plugins/audit/index.ts` | A plugin in a folder, which can hold helper files such as `format.ts` |
| `plugins.json` | The npm plugins to load, for example `{ "packages": ["@beavory/logger"] }` |
| `npm/` | npm's own files, managed by `install()` |

- Every top-level file in `plugins/` with a `.mjs`, `.js`, `.cjs`, `.mts`, `.ts` or `.cts` extension is a plugin entry. Declaration files are skipped. So a helper module at the top level would be loaded as a plugin and fail: put helpers inside a folder plugin.
- A folder is one plugin, entered through its `index` file. A folder with two index files, such as `index.ts` and `index.js`, throws `Ambiguous plugin entry`.
- Neither the constructor nor `load()` creates the directory. A missing `plugins/` folder or `plugins.json` counts as empty. `install()` creates `npm/`.
- A local plugin can import packages from its own folder's `node_modules` and also from `npm/`, so a plugin file can use a dependency you installed there.

## Load plugins

`load()` with no argument loads everything `discover()` lists: the local entries sorted by file name, then the packages in `plugins.json` in their listed order. That order becomes the order of the Controller's `plugins` array, and so the order in which their hooks run. When order matters, for example a policy plugin that must decide before an approval plugin asks, name files so they sort that way (`10-policy.ts`, `20-approval.ts`).

Pass a list to load only some sources:

```ts
const plugins = await manager.load(["./plugins/greeting.ts", "@beavory/logger"]);
```

Relative and absolute paths start at the plugin directory. Package names resolve from `npm/`.

Loading stops at the first source that fails, and `load()` rejects with `Cannot load plugin <source>: <reason>`. Typical reasons are a module that throws on import, a default export without `id` and `setup()` (`Expected a default Plugin export with id and setup(beavory)`), and two plugins with the same ID (`Duplicate plugin ID`). Nothing is set up yet at that point, so a failed load never leaves half-registered plugins, though code a module ran on import is not undone. Errors from `setup()` itself come later, from `controller.initialize()`.

Node caches imported modules for the life of the process. Restart the host after you change or update a plugin on disk; loading again in the same process returns the old code.

## Install plugins from npm

```ts
const manager = new PluginManager({ directory: resolve(".beavory"), hostUrl: import.meta.url });
try {
  await manager.install("@beavory/logger");
  await manager.update();
  await manager.remove("@beavory/logger");
} finally {
  manager.dispose();
}
```

- `install(source)` runs npm in `npm/`, saves the exact version, and adds the package name to `plugins.json`. Other fields of `plugins.json` and `npm/package.json` are kept. It resolves to the installed package name.
- A source can be an npm spec (`@beavory/logger`, `@beavory/logger@0.1.1`) or a local path, absolute, `./…` or `file:…`, resolved from the plugin directory. For a git URL, tarball or other URL, also pass the package name: `install("git+https://example.com/team/plugin.git#v1", { name: "my-plugin" })`. A given `name` that does not match the source's package throws.
- `update()` updates every installed plugin, or one when you pass its name. A package installed from the npm registry moves to its latest version, saved exactly again. Git and local sources go through `npm update`. A name that is not an installed plugin throws.
- `remove(name)` uninstalls the package and drops it from `plugins.json`. It never deletes files in `plugins/`.

npm must be installed next to Node or on `PATH`. Installs, updates and removals from one manager run one at a time, but nothing coordinates two processes: run one mutating process per directory. A failed npm run is not rolled back, and npm may run the package's lifecycle scripts.

## Publish a plugin to npm

Publish compiled JavaScript with the plugin instance as the default export. Declare `@beavory/core` as an optional peer dependency, so npm does not install a second copy of the SDK next to the host's, and as a dev dependency to build and type-check:

```json
{
  "name": "@acme/beavory-greeting",
  "version": "1.0.0",
  "type": "module",
  "exports": { ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" } },
  "files": ["dist"],
  "peerDependencies": { "@beavory/core": "^0.2.0" },
  "peerDependenciesMeta": { "@beavory/core": { "optional": true } },
  "devDependencies": { "@beavory/core": "^0.2.0" }
}
```

Why the SDK must be shared: classes such as `BeavoryError` and checks such as `BeavoryError.isInstance()` only match across one copy of `@beavory/core`. When the host loads your package, its `@beavory/core` imports are redirected to the host's copy, including lazy `import()` calls. The loader does not adapt APIs, so declare the range of `@beavory/core` versions you support.

Also export the class, so applications that do not use `PluginManager` can create it with their own options. `@beavory/logger` does both: `new LoggerPlugin({ level: "debug" })` in code, and a default instance with default options for `manager.install("@beavory/logger")`. The default instance cannot take options from the host, so give it defaults that work everywhere.

## Change a plugin without breaking saved work

Executions can outlive your code. An execution can stop at a pending approval and resume days later, or be recovered after a crash, on whatever version of your plugin is installed then. Beavory saves each plugin's `version` and `configurationId` with every execution, and refuses to continue saved work under different values with `ResumeIncompatible`, so an old checkpoint never runs on code that cannot handle it.

```ts
import { tool, type Plugin, type PluginContext } from "@beavory/core";

class BlockToolsPlugin implements Plugin {
  readonly id = "block-tools";
  readonly version = 2;
  readonly configurationId: string;
  readonly #blocked: ReadonlySet<string>;

  constructor(blocked: readonly string[]) {
    this.#blocked = new Set(blocked);
    this.configurationId = JSON.stringify([...this.#blocked].sort());
  }

  setup(beavory: PluginContext): void {
    beavory.hook(tool.before, event => {
      if (this.#blocked.has(event.payload.tool.name))
        return { decision: "deny", reason: "This tool is turned off." };
    });
  }
}
```

- Raise `version` (default `1`) when a change makes saved interrupts or state unsafe to continue, such as a different meaning for an interrupt's answer.
- Set `configurationId` from the options that change behavior. Two installations with different blocked tools then cannot continue each other's work. `ToolApprovalPlugin` in [Suspend and resume](plugins-and-hooks/suspend-and-resume.md) does the same with its tool list.
- Leave both alone for changes that old work can safely continue under, such as better wording in an instruction. Raising them strands every pending interrupt.
- Plugin state and interruptions carry their own `version`. When you change a state's `schema`, raise the state's `version` and give it a `migrate` function to read data saved by an older version, instead of raising the plugin's `version`; see [Plugins and hooks: keep state between turns](plugins-and-hooks/state.md).

## Related

| Goal | Start here |
| --- | --- |
| Write the plugin itself | [Plugins and hooks](plugins-and-hooks/index.md) |
| Generate a plugin file in a project | [CLI](../docs/cli.md) |
| See a published plugin | [Logger](logger.md) |
| Write a plugin step by step | [Build a plugin](plugins-and-hooks/build.md) |

Every `PluginManager` method and option is in the [Plugin reference](../reference/plugin.md#pluginmanager).
