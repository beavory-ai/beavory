---
title: Start, use and close
description: "Start a sandbox once, share it and close it."
---

# Start, use and close

A sandbox belongs to you, not to the plugin that uses it. You start it and you close it.

## The three steps

A sandbox moves through three steps:

1. **Construct.** The constructor validates options and the platform and throws `InvalidConfiguration` when the sandbox cannot work here. It does no slow work.
2. **Start.** `start()` prepares the sandbox. `LocalSandbox` creates its temporary directory (and the proxy if you allowed hosts). `DockerSandbox` checks the engine, pulls the image if needed and creates the container. `start()` is idempotent and concurrent calls share one start; `spawn()` calls it for you.
3. **Close.** `close()` kills running commands and removes what the sandbox created: the temporary directory, the container, the proxy and the network. Files written in the project stay. `start()` and `spawn()` after `close()` reject with `SandboxClosed`, so a closed sandbox cannot be reused.

**You own the sandbox.** Workspace and Code Mode call `start()` in their `setup()`, so a sandbox that cannot start (Docker not running, image not found) fails `controller.initialize()` with `SandboxUnavailable` instead of failing the model's first command. They never call `close()`, so one instance can serve several plugins, and you close it after the Controller:

```ts
import { Agent, Controller } from "@beavory/core";
import { defineTool } from "@beavory/core/tool";
import { MockModel } from "@beavory/core/testing";
import { CodeModePlugin } from "@beavory/code-mode";
import { DockerSandbox } from "@beavory/sandbox";
import { WorkspacePlugin } from "@beavory/workspace";
import { z } from "zod";

const listEvents = defineTool({
  name: "listEvents",
  description: "List calendar events on one day.",
  inputSchema: z.object({ date: z.string().describe("YYYY-MM-DD") }),
  execute: () => [{ title: "Standup", start: "09:00" }],
});

const sandbox = new DockerSandbox({ root: process.cwd() });
const agent = new Agent({ id: "assistant", model: new MockModel([{ text: "Ready." }]) });
const controller = new Controller({
  id: "my-app",
  agent,
  plugins: [
    new WorkspacePlugin({ sandbox }),
    new CodeModePlugin({ tools: { calendar: [listEvents] }, sandbox }),
  ],
});

try {
  await controller.initialize(); // starts the sandbox once, for both plugins
  await agent.generate("Get ready.");
} finally {
  await controller.dispose();
  await sandbox.close(); // after the Controller: plugins never close it
}
```

Every command shares the sandbox's temporary directory, caches and (for Docker) container. To keep users or conversations apart, create one sandbox per Controller and close each yourself.

If your process ends before `close()`, `LocalSandbox` still removes its temporary directories, as long as Node runs its `exit` event: an uncaught error or `process.exit()` does, but a kill signal such as an unhandled Ctrl+C does not. `DockerSandbox` leaves its containers and network behind. They carry the `beavory.sandbox` label, so you can remove them:

```sh
docker rm -f $(docker ps -aq --filter label=beavory.sandbox)
docker network rm $(docker network ls -q --filter label=beavory.sandbox)
```

This also removes the sandboxes of applications that are still running.
