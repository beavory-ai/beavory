import type { AttachedPlugin, Controller } from "@beavory/core";
import { BeavoryServerError, SERVER_ERROR_CODE } from "../errors.js";
import { required } from "../http/protocol.js";
import { OBSERVER_PLUGIN_ID } from "./observer-plugin.js";

/** Takes plugins off running Controllers and puts them back; those it took off are kept until the process ends. */
export class PluginSwitch {
  private readonly detached = new WeakMap<Controller, Map<string, AttachedPlugin>>();
  // One change at a time, so that an attach sees what the detach before it did.
  private last: Promise<unknown> = Promise.resolve();
  constructor(private readonly allowed: boolean) { }

  /** The attached plugins in the order of their hooks, then the detached ones. */
  list(controller: Controller): (AttachedPlugin & { attached: boolean })[] {
    const attached = this.attached(controller), ids = new Set(attached.map(({ plugin }) => plugin.id));
    return [...attached.map(entry => ({ ...entry, attached: true })),
    ...[...this.detached.get(controller)?.values() ?? []].filter(({ plugin }) => !ids.has(plugin.id)).map(entry => ({ ...entry, attached: false }))];
  }
  detach(controller: Controller, id: string): Promise<void> {
    return this.change(async () => {
      const entry = this.find(controller, id);
      if (!entry.attached) return;
      await controller.plugins.detach(id);
      const kept = this.detached.get(controller) ?? new Map<string, AttachedPlugin>();
      this.detached.set(controller, kept.set(id, entry));
    });
  }
  attach(controller: Controller, id: string): Promise<void> {
    return this.change(async () => {
      const entry = this.find(controller, id);
      if (entry.attached) return;
      await controller.plugins.attach(entry.plugin);
      this.detached.get(controller)!.delete(id);
    });
  }
  private attached(controller: Controller): readonly AttachedPlugin[] {
    return controller.plugins.list().filter(({ plugin }) => plugin.id !== OBSERVER_PLUGIN_ID);
  }
  private find(controller: Controller, id: string) { return required(this.list(controller).find(({ plugin }) => plugin.id === id)); }
  private async change(action: () => Promise<void>): Promise<void> {
    if (!this.allowed) throw new BeavoryServerError(SERVER_ERROR_CODE.FORBIDDEN,
      "Callers of this server may not attach or detach plugins; server.managePlugins: true allows it");
    const next = this.last.then(action);
    this.last = next.catch(() => { });
    return next;
  }
}
