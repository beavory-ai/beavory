---
title: Package and load plugins
description: Ship a plugin as a file or an npm package and let a Node host load and install plugins at startup with PluginManager.
---

# Package and load plugins

Most applications build their plugins in code and pass them to the Controller, as in [Plugins and hooks](plugins-and-hooks.md). This page is for the other case: a host, such as a CLI, that loads plugins it does not know at build time. You package a plugin as a module whose default export is the plugin instance, and the host loads it with `PluginManager` from `@tessar/core/plugin`.

## Quickstart

Put a plugin file in a plugin directory. Save this as `.tessar/plugins/greeting.ts`:

```ts
import { type Plugin, type PluginContext } from "@tessar/core";
import { createTool } from "@tessar/core/tool";
import { z } from "zod";

class GreetingPlugin implements Plugin {
  readonly id = "greeting";

  setup(tessar: PluginContext): void {
    tessar.tools.register(createTool({
      name: "greet",
      description: "Greet one person by name.",
      inputSchema: z.object({ name: z.string() }),
      execute: ({ name }) => `Hello, ${name}!`,
    }));
  }
}

export default new GreetingPlugin();
```

Then load the directory from your host. Save this as `host.ts` next to `.tessar/`:

```ts
import { resolve } from "node:path";
import { Agent, Controller } from "@tessar/core";
import { PluginManager } from "@tessar/core/plugin";
import { ScriptedProvider } from "@tessar/core/testing";

const manager = new PluginManager({ directory: resolve(".tessar"), hostUrl: import.meta.url });
let controller: Controller | undefined;

try {
  const plugins = await manager.load();
  console.log(plugins.map(plugin => plugin.id)); // [ "greeting" ]

  const agent = new Agent({ id: "host", model: new ScriptedProvider([{ text: "Hi!" }]) });
  controller = new Controller({ id: "host", agent, plugins });
  await controller.initialize();
} finally {
  try { await controller?.dispose(); } finally { manager.dispose(); }
}
```

Run `node host.ts`. It prints `[ 'greeting' ]`.

What to know:

- The default export must be a plugin object (with `id` and `setup`), not a class. The loader does not call `new` and does not call `setup()`: the Controller does.
- `hostUrl: import.meta.url` makes the plugin's `@tessar/*` imports resolve to your host's copy of the SDK, so the plugin needs no copy of its own.
- Dispose the manager after the Controller, in a `finally` block, even when loading or `initialize()` fails.
- Node 24.22.1 or newer runs local `.ts` plugins directly, as long as they use only erasable TypeScript: no enums, no parameter properties, no TSX and no `tsconfig` path aliases.

## When to use PluginManager

- **Pass plugin instances** in code when your application decides its plugins. That covers most apps, servers included.
- **Use PluginManager** when the people running your host choose the plugins: a CLI with a plugin folder, or one that installs plugins from npm.

`PluginManager` needs Node.js. Import it only from `@tessar/core/plugin`; the main `@tessar/core` entry does not depend on it.

## Lay out the plugin directory

You choose the directory; `.tessar` is only an example. `load()` reads:

```text
.tessar/
  plugins/           local plugins, loaded in name order
    greeting.ts      a single-file plugin
    audit/index.ts   a folder plugin; keep its helper modules in the folder
  plugins.json       { "packages": ["@tessar/logger"] }, npm plugins to load
  npm/               npm's package.json and node_modules, managed by install()
```

- Every top-level file in `plugins/` is treated as a plugin entry. Put helpers inside a folder plugin.
- Plugin IDs must be unique across everything loaded.
- Pass a list to load only some sources: `manager.load(["./plugins/greeting.ts", "@tessar/logger"])`. Relative paths start at the directory; package names resolve from `npm/`.
- Neither the constructor nor `load()` creates the directory. Create `plugins/` yourself; `install()` creates `npm/`.

## Install plugins from npm

```ts
const manager = new PluginManager({ directory: resolve(".tessar"), hostUrl: import.meta.url });
try {
  await manager.install("@tessar/logger");
  await manager.update();
  await manager.remove("@tessar/logger");
} finally {
  manager.dispose();
}
```

- `install()` runs npm in `npm/`, saves the exact version and adds the package to `plugins.json`. A source can be an npm spec or a local path (relative to the plugin directory). For a git URL or tarball, pass the package name: `install("git+https://example.com/team/plugin.git#v1", { name: "my-plugin" })`.
- `update()` updates every installed plugin, or one when you pass its name. A package from the npm registry moves to its latest version, saved exactly again; git and local sources go through `npm update`.
- Run one mutating process per directory. npm may run package lifecycle scripts, and a failed npm run is not rolled back.
- Node caches modules. Restart the host after you update or change a plugin on disk.

Loading and installing run the plugin's code. Load only sources you trust.

## Publish a plugin to npm

Publish compiled JavaScript with the plugin instance as the default export. Declare `@tessar/core` as an optional peer dependency, so npm does not install a second copy of the SDK next to the host's, and as a dev dependency to build and type-check:

```json
{
  "name": "@acme/tessar-greeting",
  "version": "1.0.0",
  "type": "module",
  "exports": { ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" } },
  "files": ["dist"],
  "peerDependencies": { "@tessar/core": "^0.1.0" },
  "peerDependenciesMeta": { "@tessar/core": { "optional": true } },
  "devDependencies": { "@tessar/core": "^0.1.0" }
}
```

Also export the class, so applications that do not use `PluginManager` can create it with their own options. `@tessar/logger` does both: `new LoggerPlugin({ level: "debug" })` in code, and a default instance for `manager.install("@tessar/logger")`.

## Change a plugin without breaking saved work

Tessar saves each plugin's `version` and `configurationId` with every execution. Resuming or recovering work saved under a different value fails with `ResumeIncompatible`, so old checkpoints never continue on code that cannot handle them.

- Raise `version` when a change makes saved interrupts or state unsafe to continue.
- Set `configurationId` from options that change behavior. The example `ToolApprovalPlugin` uses its sorted tool list.
- Plugin state and interruptions carry their own `schemaVersion` and `version`. Give state a `migrate` function to read data saved by an older version.

## Next

| Goal | Start here |
| --- | --- |
| Write the plugin itself | [Plugins and hooks](plugins-and-hooks.md) |
| See a published plugin | [Logger](logger.md) |
| Copy a working plugin | [Example plugins](examples.md) |

Every `PluginManager` method and option is in the [Plugin reference](../reference/plugin.md#pluginmanager).
