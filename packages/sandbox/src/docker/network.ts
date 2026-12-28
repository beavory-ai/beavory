import { createHash, randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Socket } from "node:net";
import { extname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { BeavorySandboxError, sandboxUnavailable } from "../errors.js";
import type { domainRules } from "../options.js";
import type { Engine } from "./engine.js";

/** What the image of sandboxes starts from, and the image of the proxy, which needs a Node that strips types. */
export const DEFAULT_IMAGE = "node:24-slim";
/** Docker's network mode for a container without network. */
export const NO_NETWORK = "none";
export const NO_NEW_PRIVILEGES = "no-new-privileges";
/** Docker's status for a name in use, or a container in the wrong state (an exec in a stopped one, after Docker Desktop restarts, say). */
export const CONFLICT = 409;
/** Docker's status for a container, network or exec that does not exist. */
export const NOT_FOUND = 404;
const FIRST_HTTP_ERROR = 400;
// No host address on the internal network's bridge: otherwise its gateway IP reaches every host service listening on all interfaces.
const NO_HOST_ADDRESS = { "com.docker.network.bridge.inhibit_ipv4": "true" };
const DEFAULT_BRIDGE = "bridge";
// Docker's own address ranges run out at about 30 networks, so each network asks for 16 addresses in 10.128.0.0/9.
// The bridge has no host address, so no route on the host can change.
const SUBNET_BITS = 28;
const SUBNET_SIZE = 2 ** (32 - SUBNET_BITS);
const SUBNET_COUNT = 2 ** (SUBNET_BITS - 9);
const SUBNET_TRIES = 20;
const SUBNET_TAKEN = /overlap/i;
// The proxy runs startProxy from the module beside this one: .js when built, .ts when tests run the source.
// shortcut: a bundler that inlines this package drops proxy.js; ship it beside the bundle if allowedDomains is used.
const PROXY_MODULE = new URL(`../proxy${extname(fileURLToPath(import.meta.url))}`, import.meta.url);
const PROXY_PORT = 3128;
const PROXY_ALLOWED = "BEAVORY_ALLOWED_DOMAINS";
const PROXY_DENIED = "BEAVORY_DENIED_DOMAINS";
const PROXY_READY = "BEAVORY_PROXY_READY";
const PROXY_READY_TIMEOUT_MS = 10_000;
const PROXY_VARIABLES = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"];
// Lets allowedDomains name the host on Linux engines too; Docker Desktop defines it already.
const HOST_GATEWAY = "host.docker.internal:host-gateway";
const POLL_MS = 50;

export type DomainRules = ReturnType<typeof domainRules>;

/** Creates an internal network without a host address; rejects with Docker's status 409 when `name` is taken. */
export async function createNetwork(engine: Engine, name: string, labels: Record<string, string>): Promise<void> {
  for (let tries = 1; ; tries++) {
    const start = 2 ** 23 + randomInt(SUBNET_COUNT) * SUBNET_SIZE;
    const Subnet = `10.${start >> 16}.${(start >> 8) & 255}.${start & 255}/${SUBNET_BITS}`;
    try {
      return await engine.call("POST", "/networks/create", { Name: name, Internal: true, Labels: labels, Options: NO_HOST_ADDRESS, IPAM: { Config: [{ Subnet }] } });
    } catch (error) {
      if (tries === SUBNET_TRIES || !(error instanceof BeavorySandboxError) || !SUBNET_TAKEN.test(error.message)) throw error;
    }
  }
}

/** The environment that sends a command's HTTP traffic to the proxy at `host`, except to servers in its own container and to the proxy itself. */
export function proxyEnvironment(host: string): string[] {
  return [...PROXY_VARIABLES.map((name) => `${name}=http://${host}:${PROXY_PORT}`), ...["NO_PROXY", "no_proxy"].map((name) => `${name}=localhost,127.0.0.1,::1,${host}`)];
}

function proxyScript(tethered = false): string {
  // Built at run time: a proxy that crashes prints its source, which must not read as ready.
  return `${readFileSync(PROXY_MODULE, "utf8")}
startProxy(JSON.parse(process.env.${PROXY_ALLOWED}), JSON.parse(process.env.${PROXY_DENIED})).ref().listen(${PROXY_PORT}, () => console.log(${JSON.stringify([...PROXY_READY])}.join("")));${tethered ? '\nprocess.stdin.resume().on("end", () => process.exit());' : ""}`;
}

/** Identifies a proxy by what it does, so providers with the same rules and version share one. */
export function proxyKey(domains: DomainRules): string {
  return createHash("sha256").update(JSON.stringify([proxyScript(), domains])).digest("hex").slice(0, 32);
}

/** What a container that must not outlive this process is created with; its main process ends when its input does. */
export const TETHERED = { OpenStdin: true, StdinOnce: true };

/** Starts a `TETHERED` container with its input held open by this process, so Docker ends it when the process dies. */
export async function startTethered(engine: Engine, container: string): Promise<void> {
  const input = await engine.upgrade(`/containers/${container}/attach?stream=1&stdin=1`);
  // Neither keeps the process alive nor fails it: a container Docker stopped is started again when it is needed.
  (input.on("error", () => undefined).resume() as Socket).unref();
  await engine.call("POST", `/containers/${container}/start`);
}

/** Starts a proxy container on the default bridge, connected to `network` if given, and waits until it listens. Without a `name` it ends with this process; with a name in use, joins that proxy. */
export async function startProxyContainer(
  engine: Engine, domains: DomainRules, labels: Record<string, string>, { name, network }: { name?: string; network?: string },
): Promise<string> {
  await engine.pull(DEFAULT_IMAGE);
  let id = name;
  try {
    ({ Id: id } = await engine.call<{ Id: string }>("POST", `/containers/create${name === undefined ? "" : `?name=${name}`}`, {
      Image: DEFAULT_IMAGE, Entrypoint: ["node", "--input-type=module-typescript", "-e", proxyScript(name === undefined)], Cmd: [], ...(name === undefined ? TETHERED : {}),
      Env: [`${PROXY_ALLOWED}=${JSON.stringify(domains.allowed)}`, `${PROXY_DENIED}=${JSON.stringify(domains.denied)}`], Labels: labels,
      HostConfig: {
        Init: true, NetworkMode: DEFAULT_BRIDGE, ExtraHosts: [HOST_GATEWAY], SecurityOpt: [NO_NEW_PRIVILEGES],
        // A shared proxy outlives its creator, also when Docker restarts.
        ...(name === undefined ? {} : { RestartPolicy: { Name: "unless-stopped" } }),
      },
    }));
  } catch (error) {
    if (name === undefined || !hasStatus(error, CONFLICT)) throw error;
  }
  if (network !== undefined) await engine.call("POST", `/networks/${network}/connect`, { Container: id });
  await (name === undefined ? startTethered(engine, id!) : engine.call("POST", `/containers/${id}/start`));
  for (const deadline = Date.now() + PROXY_READY_TIMEOUT_MS; ;) {
    const logs = await engine.send("GET", `/containers/${id}/logs?stdout=true&stderr=true`);
    if (logs.status < FIRST_HTTP_ERROR && logs.text.includes(PROXY_READY)) return id!;
    if (Date.now() > deadline)
      throw sandboxUnavailable(`The Docker proxy container for allowedDomains did not start: ${logs.text.replace(/[\0-\x08]/g, "")}`);
    await sleep(POLL_MS);
  }
}

/** Whether `error` is Docker's answer with this HTTP status. */
export function hasStatus(error: unknown, status: number): boolean {
  return error instanceof BeavorySandboxError && error.details?.status === status;
}
