import { lookup as resolve } from "node:dns";
import { createServer, request, type Server } from "node:http";
import { BlockList, connect, isIP, isIPv6, type LookupFunction } from "node:net";
import { networkInterfaces } from "node:os";

/** The `allowedDomains` entry for every host on the public internet. */
export const ANY_HOST = "*";
const HTTPS_PORT = 443;
const FORBIDDEN = 403;
const BAD_REQUEST = 400;
const BAD_GATEWAY = 502;
const ADDRESS_REFUSED = "BEAVORY_ADDRESS_REFUSED";
/** Addresses that are not on the public internet: loopback, private, link-local (cloud metadata), shared, reserved and multicast. */
const INTERNAL_NETWORKS = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4],
  ["::", 96], ["64:ff9b:1::", 48], ["2001::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const;

const family = (address: string) => isIPv6(address) ? "ipv6" : "ipv4";
/** An IPv6 host without the brackets a URL puts around it. */
const unbracketed = (host: string) => host.startsWith("[") ? host.slice(1, -1) : host;

const internal = new BlockList();
for (const [network, prefix] of INTERNAL_NETWORKS) internal.addSubnet(network, prefix, family(network));

function isInternal(address: string): boolean {
  if (internal.check(address, family(address))) return true;
  // This machine's own addresses can be public ones, and change while it runs.
  const own = new BlockList();
  for (const entry of Object.values(networkInterfaces()).flatMap((entries) => entries ?? [])) own.addAddress(entry.address, family(entry.address));
  return own.check(address, family(address));
}

/**
 * An HTTP proxy that forwards plain HTTP and CONNECT tunnels only to the `allowed` hosts that are not `denied`;
 * `*.example.com` matches subdomains, and `*` every host whose address is on the public internet. Not yet listening.
 */
export function startProxy(allowed: readonly string[], denied: readonly string[] = []): Server {
  const anyHost = allowed.includes(ANY_HOST);
  const listed = allowed.filter((domain) => domain !== ANY_HOST);
  const deniedAddresses = new BlockList();
  for (const address of denied.map(unbracketed)) if (isIP(address)) deniedAddresses.addAddress(address, family(address));
  const matches = (name: string, domains: readonly string[]) =>
    domains.some((domain) => domain.startsWith("*.") ? name.endsWith(domain.slice(1)) : name === domain);
  /** The lookup to connect to `host` with, which refuses addresses the rules leave out; undefined when they refuse the host itself. */
  const permit = (host: string): LookupFunction | undefined => {
    // `example.com.` is the same host as `example.com`.
    const name = host.toLowerCase().replace(/\.+$/, "");
    const named = matches(name, listed);
    if (matches(name, denied) || !(named || anyHost)) return undefined;
    // Checked on the address connected to, so a name cannot resolve to a public address first and an internal one later.
    const permits = (address: string) => !deniedAddresses.check(address, family(address)) && (named || !isInternal(address));
    // A connection to an address does no lookup.
    const literal = unbracketed(name);
    if (isIP(literal) && !permits(literal)) return undefined;
    return (hostname, options, done) => resolve(hostname, { ...options, all: true }, (error, found) => {
      if (error) return done(error, []);
      const open = found.filter(({ address }) => permits(address));
      if (!open.length) return done(Object.assign(new Error("The address is not allowed"), { code: ADDRESS_REFUSED }), []);
      if (options.all) done(null, open);
      else done(null, open[0]!.address, open[0]!.family);
    });
  };
  const refused = (error: NodeJS.ErrnoException) => error.code === ADDRESS_REFUSED;
  const server = createServer((incoming, outgoing) => {
    let url: URL;
    try {
      url = new URL(incoming.url ?? "");
    } catch {
      outgoing.writeHead(BAD_REQUEST).end();
      return;
    }
    const lookup = url.protocol === "http:" ? permit(url.hostname) : undefined;
    if (!lookup) {
      outgoing.writeHead(FORBIDDEN).end();
      return;
    }
    // No agent: the global one could hand over a connection the application opened to a host refused here.
    const upstream = request(url, { method: incoming.method, headers: incoming.headers, lookup, agent: false }, (reply) => {
      outgoing.writeHead(reply.statusCode ?? BAD_GATEWAY, reply.headers);
      reply.pipe(outgoing);
    });
    upstream.on("error", (error) => {
      if (refused(error)) outgoing.writeHead(FORBIDDEN).end();
      else outgoing.destroy();
    });
    incoming.pipe(upstream);
  });
  server.on("connect", (incoming, client, head) => {
    // A command that hangs up must not crash the host process, also while it is being refused.
    client.on("error", () => client.destroy());
    let target: URL;
    try {
      // Not http:, whose parser drops an explicit port 80.
      target = new URL(`https://${incoming.url}`);
    } catch {
      client.end(`HTTP/1.1 ${BAD_REQUEST} Bad Request\r\n\r\n`);
      return;
    }
    const refuse = () => client.end(`HTTP/1.1 ${FORBIDDEN} Forbidden\r\n\r\n`);
    const { hostname, port } = target;
    const lookup = permit(hostname);
    if (!lookup) {
      refuse();
      return;
    }
    const upstream = connect({ port: Number(port) || HTTPS_PORT, host: unbracketed(hostname), lookup }, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(client).pipe(upstream);
    });
    upstream.on("error", (error) => {
      if (refused(error)) refuse();
      else client.destroy();
    });
    client.on("error", () => upstream.destroy());
  });
  // The proxy serves commands; it must not keep the host process alive.
  server.unref();
  return server;
}
