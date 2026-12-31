import type { Controller } from "@beavory/core";
import { json, noContent, type EndpointRequest, type EndpointRouter } from "../endpoint.js";
import { pluginDescriptor } from "../descriptors.js";
import { body, query, ROUTE_PARAM } from "../protocol.js";
import type { PluginSwitch } from "../../runtime/plugin-switch.js";
import type { RuntimeRegistry } from "../../runtime/runtime-registry.js";
import { AGENT_PATH } from "./agents.js";
import { controllerId } from "./sessions.js";

const PLUGINS_PATH = AGENT_PATH + "/plugins";
const PLUGIN_PATH = PLUGINS_PATH + "/:pluginId";

export function registerPlugins(app: EndpointRouter, runtimes: () => RuntimeRegistry, plugins: Pick<PluginSwitch, "list" | "attach" | "detach">) {
  const controller = (c: EndpointRequest): Controller => runtimes().controllers.get(controllerId(runtimes(), c))!;
  app.get(PLUGINS_PATH, c => { query(c, []); return json(plugins.list(controller(c)).map(pluginDescriptor)); });
  for (const action of ["attach", "detach"] as const)
    app.post(`${PLUGIN_PATH}/${action}`, async c => { await body(c, []); await plugins[action](controller(c), c.param(ROUTE_PARAM.PLUGIN_ID)!); return noContent(); });
}
