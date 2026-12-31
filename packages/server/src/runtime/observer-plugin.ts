import { Session, stateChanged, stream, thread, type Plugin, type PluginContext, type Records } from "@beavory/core";
import type { ThreadStateHub } from "./thread-state-hub.js";

export const OBSERVER_PLUGIN_ID = "beavory.server.observer";

export class ObserverPlugin implements Plugin {
  readonly id = OBSERVER_PLUGIN_ID;
  constructor(private readonly records: (store: Records) => void,
    private readonly hub: ThreadStateHub) { }
  setup(context: PluginContext): void {
    this.records(context.storage.records);
    for (const name of [stateChanged, stream.started, stream.resumed, stream.end, stream.suspended, stream.error, thread.deleted] as const)
      context.hook(name, (event, execution) => {
        if (execution.session instanceof Session && event.controllerId) this.hub.attach(event.controllerId, execution.session);
        this.hub.observe(event);
      });
  }
}
