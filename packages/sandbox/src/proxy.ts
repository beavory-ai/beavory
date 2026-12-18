import { createServer, request, type Server } from "node:http";
import { connect } from "node:net";

const HTTPS_PORT = 443;
const FORBIDDEN = 403;
const BAD_REQUEST = 400;
const BAD_GATEWAY = 502;

/** An HTTP proxy that forwards plain HTTP and CONNECT tunnels only to `allowedDomains`; `*.example.com` matches subdomains. Not yet listening. */
export function startProxy(allowedDomains: readonly string[]): Server {
  const permits = (host: string) => {
    const name = host.toLowerCase();
    return allowedDomains.some((domain) => domain.startsWith("*.") ? name.endsWith(domain.slice(1)) : name === domain);
  };
  const server = createServer((incoming, outgoing) => {
    let url: URL;
    try {
      url = new URL(incoming.url ?? "");
    } catch {
      outgoing.writeHead(BAD_REQUEST).end();
      return;
    }
    if (url.protocol !== "http:" || !permits(url.hostname)) {
      outgoing.writeHead(FORBIDDEN).end();
      return;
    }
    const upstream = request(url, { method: incoming.method, headers: incoming.headers }, (reply) => {
      outgoing.writeHead(reply.statusCode ?? BAD_GATEWAY, reply.headers);
      reply.pipe(outgoing);
    });
    upstream.on("error", () => outgoing.destroy());
    incoming.pipe(upstream);
  });
  server.on("connect", (incoming, client, head) => {
    let target: URL;
    try {
      target = new URL(`http://${incoming.url}`);
    } catch {
      client.end(`HTTP/1.1 ${BAD_REQUEST} Bad Request\r\n\r\n`);
      return;
    }
    const { hostname, port } = target;
    if (!permits(hostname)) {
      client.end(`HTTP/1.1 ${FORBIDDEN} Forbidden\r\n\r\n`);
      return;
    }
    const upstream = connect(Number(port) || HTTPS_PORT, hostname, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(client).pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
  });
  // The proxy serves commands; it must not keep the host process alive.
  server.unref();
  return server;
}
