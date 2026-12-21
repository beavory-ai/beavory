import { Controller, type Agent, type Plugin } from "@tessar/core";

export function create{{className}}Controller<A extends Agent<any, any, any>>(options: { agent: A; plugins?: readonly Plugin[] }) {
  return new Controller({ id: "{{name}}", ...options });
}
