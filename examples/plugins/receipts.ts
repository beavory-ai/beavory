import { createTool, defineEffect, type HookSpec, type Plugin, type PluginContext } from "@beavory/core";
import { z } from "zod";

export interface MailService {
  send(mail: { orderId: string; email: string; idempotencyKey: string }): Promise<{ id: string }>;
  /** The mail sent with this key, or null when none was. */
  find(idempotencyKey: string): Promise<{ id: string } | null>;
}

declare module "@beavory/core" {
  interface EventMap {
    "receipt.sent": HookSpec<{ orderId: string; receiptId: string }>;
  }
}

export class ReceiptPlugin implements Plugin {
  readonly id = "receipts";
  private readonly mail: MailService;

  constructor(mail: MailService) {
    this.mail = mail;
  }

  setup(beavory: PluginContext): void {
    const sendReceipt = defineEffect({
      id: "receipts:send",
      version: 1,
      inputSchema: z.object({ orderId: z.string(), email: z.string() }),
      outputSchema: z.object({ id: z.string() }),
      execute: (input, { key }) => this.mail.send({ ...input, idempotencyKey: key }),
      reconcile: async ({ key }) => {
        const receipt = await this.mail.find(key);
        return receipt ? { status: "completed", output: receipt } : { status: "safeToRetry" };
      },
    });
    beavory.effects.register(sendReceipt);

    beavory.tools.register(createTool({
      name: "send_receipt",
      description: "Email the receipt of an order to the customer.",
      inputSchema: z.object({ orderId: z.string(), email: z.string() }),
      execute: async (input, context) => {
        const receipt = await context.effects.execute(sendReceipt, input, { key: `receipt:${input.orderId}` });
        await context.events.emit("receipt.sent", { orderId: input.orderId, receiptId: receipt.id });
        return `Receipt ${receipt.id} was sent.`;
      },
    }));
  }
}
