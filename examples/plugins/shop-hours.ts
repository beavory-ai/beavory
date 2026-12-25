import { tool, ToolDecision, type Plugin, type PluginContext } from "@beavory/core";

export interface ShopHours {
  isOpen(at: Date): boolean;
}

declare module "@beavory/core" {
  interface CapabilityMap {
    "shop.hours": ShopHours;
  }
}

/** Shares the opening hours with every other plugin. */
export class ShopHoursPlugin implements Plugin {
  readonly id = "shop-hours";
  private readonly hours: ShopHours;

  constructor(hours: ShopHours) {
    this.hours = hours;
  }

  setup(beavory: PluginContext): void {
    beavory.registry.register("shop.hours", "main", this.hours);
  }
}

/** Uses the opening hours without knowing which plugin provides them. */
export class CallbackPolicyPlugin implements Plugin {
  readonly id = "callback-policy";

  setup(beavory: PluginContext): void {
    beavory.hook(tool.before, (event, { registry }) => {
      if (event.payload.tool.name !== "book_callback") return;
      const hours = registry.get("shop.hours", "main");
      if (hours && !hours.isOpen(new Date()))
        return ToolDecision.deny("The shop is closed. Offer a callback tomorrow.");
    });
  }
}
