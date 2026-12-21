import type { Agent, Controller, SessionOptions } from "@tessar/core";

export function create{{className}}Session<A extends Agent<any, any, any>>(controller: Controller<A>, options: SessionOptions = {}) {
  return controller.createSession(options);
}
