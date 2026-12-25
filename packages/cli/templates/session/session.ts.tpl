import type { Agent, Controller, SessionOptions } from "@beavory/core";

// A keeps the Agent's types on the Session that createSession returns.
export function create{{className}}Session<A extends Agent<any, any, any>>(controller: Controller<A>, options: SessionOptions = {}) {
  return controller.createSession(options);
}
