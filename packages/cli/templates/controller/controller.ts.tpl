import { Controller, type Agent, type Plugin } from "@beavory/core";

// A accepts any Agent, like Controller itself, and keeps that Agent's types.
export function create{{className}}Controller<A extends Agent<any, any, any>>(options: { agent: A; plugins?: readonly Plugin[] }) {
  return new Controller({ id: "{{name}}", ...options });
}
