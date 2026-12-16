import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { connect } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { invalidConfiguration } from "./errors.js";

export interface SandboxOptions {
  /** Hosts commands may reach through the sandbox's HTTP proxy; `*.example.com` matches subdomains. None by default, so no network. */
  allowedDomains?: readonly string[];
  /** Files and directories hidden from commands, added to the defaults. Relative paths start at root. */
  denyRead?: readonly string[];
}

export interface SandboxedCommand {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

const DEFAULT_DENY_READ = ["~/.ssh", "~/.aws", "~/.gnupg", "~/.config/gcloud", "~/.kube", "~/.docker/config.json", "~/.npmrc", "~/.netrc"];
const ENV_FILE_PREFIX = ".env";
const BWRAP = "bwrap";
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const DEFAULT_SHELL = "/bin/sh";
const LOOPBACK = "127.0.0.1";
const PROXY_DIRECTORY_PREFIX = "tessar-proxy-";
const PROXY_SOCKET = "proxy.sock";
const HTTPS_PORT = 443;
const FORBIDDEN = 403;
const BAD_REQUEST = 400;
const BAD_GATEWAY = 502;
const PROXY_VARIABLES = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"];
const BRIDGE_SOCKET = "TESSAR_SANDBOX_SOCKET";
const BRIDGE_SHELL = "TESSAR_SANDBOX_SHELL";
const BRIDGE_COMMAND = "TESSAR_SANDBOX_COMMAND";

// Runs inside the Linux sandbox, which has only loopback: it relays a local port to the host proxy's
// Unix socket, then runs the command with that port as its proxy.
const BRIDGE = `
const net = require("node:net"), { spawn } = require("node:child_process"), { constants } = require("node:os");
const { ${BRIDGE_SOCKET}: socket, ${BRIDGE_SHELL}: shell, ${BRIDGE_COMMAND}: command, ...env } = process.env;
const server = net.createServer((client) => {
  const upstream = net.connect(socket);
  client.pipe(upstream).pipe(client);
  client.on("error", () => upstream.destroy());
  upstream.on("error", () => client.destroy());
});
server.listen(0, "${LOOPBACK}", () => {
  const proxy = "http://${LOOPBACK}:" + server.address().port;
  for (const name of ${JSON.stringify(PROXY_VARIABLES)}) env[name] = proxy;
  spawn(shell, ["-c", command], { stdio: "inherit", env })
    .on("exit", (code, signal) => process.exit(code ?? 128 + (constants.signals[signal] ?? 0)));
});`;

function stringList(value: unknown, name: string): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim() || item.includes("\0")))
    invalidConfiguration(`sandbox.${name} must be a list of non-empty strings`);
  return value;
}

function startProxy(allowedDomains: readonly string[]): Server {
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
    const { hostname, port } = new URL(`http://${incoming.url}`);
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

/** Runs commands under the operating system's sandbox: writes only to root and the temporary directory, no network but allowed domains, and denied paths hidden. */
export class Sandbox {
  readonly #root: string;
  readonly #temporary: string;
  readonly #allowedDomains: readonly string[];
  readonly #denyRead: readonly string[];
  #proxy?: Promise<string | number>;

  constructor(root: string, options: true | SandboxOptions) {
    if (options !== true && (options === null || typeof options !== "object" || Array.isArray(options)))
      invalidConfiguration("sandbox must be true or an options object");
    const { allowedDomains, denyRead } = options === true ? {} : options;
    this.#allowedDomains = stringList(allowedDomains, "allowedDomains").map((domain) => domain.toLowerCase());
    this.#denyRead = [...DEFAULT_DENY_READ, ...stringList(denyRead, "denyRead")];
    if (process.platform === "linux") {
      const probe = spawnSync(BWRAP, ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-net", "--unshare-pid", "true"], { encoding: "utf8" });
      if (probe.status !== 0)
        invalidConfiguration(`The exec_command sandbox needs bubblewrap (bwrap) with user namespaces: ${probe.error?.message ?? probe.stderr.trim()}`);
    } else if (process.platform === "darwin") {
      if (!existsSync(SANDBOX_EXEC)) invalidConfiguration(`The exec_command sandbox needs ${SANDBOX_EXEC}`);
    } else {
      invalidConfiguration("The exec_command sandbox is available on Linux and macOS only");
    }
    this.#root = realpathSync(root);
    this.#temporary = realpathSync(tmpdir());
  }

  /** Existing denied paths, resolved now so files created since the last command are covered. */
  #hidden(): { path: string; directory: boolean }[] {
    const paths = this.#denyRead.map((path) => path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : resolve(this.#root, path));
    for (const name of readdirSync(this.#root)) if (name.startsWith(ENV_FILE_PREFIX)) paths.push(join(this.#root, name));
    return paths.filter((path) => existsSync(path)).map((path) => {
      const real = realpathSync(path);
      return { path: real, directory: statSync(real).isDirectory() };
    });
  }

  /** The proxy's Unix socket on Linux, or its loopback port on macOS. */
  #listen(): Promise<string | number> {
    return this.#proxy ??= new Promise((done, fail) => {
      const server = startProxy(this.#allowedDomains).once("error", fail);
      if (process.platform !== "linux") {
        server.listen(0, LOOPBACK, () => done((server.address() as { port: number }).port));
        return;
      }
      const directory = mkdtempSync(join(this.#temporary, PROXY_DIRECTORY_PREFIX));
      process.once("exit", () => rmSync(directory, { recursive: true, force: true }));
      const socket = join(directory, PROXY_SOCKET);
      server.listen(socket, () => done(socket));
    });
  }

  async wrap(command: string, shell = DEFAULT_SHELL, env: NodeJS.ProcessEnv): Promise<SandboxedCommand> {
    const proxy = this.#allowedDomains.length ? await this.#listen() : undefined;
    const hidden = this.#hidden();
    if (process.platform === "linux") {
      const args = [
        "--die-with-parent", "--new-session", "--unshare-pid", "--unshare-net",
        "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc",
        "--bind", this.#temporary, this.#temporary, "--bind", this.#root, this.#root,
        ...hidden.flatMap(({ path, directory }) => directory ? ["--tmpfs", path] : ["--ro-bind", "/dev/null", path]),
        "--chdir", this.#root, "--",
      ];
      if (proxy === undefined) return { file: BWRAP, args: [...args, shell, "-c", command], env };
      return {
        file: BWRAP,
        args: [...args, process.execPath, "-e", BRIDGE],
        env: { ...env, [BRIDGE_SOCKET]: String(proxy), [BRIDGE_SHELL]: shell, [BRIDGE_COMMAND]: command },
      };
    }
    // shortcut: macOS profile is untested in CI; verify on a Mac before relying on it.
    const parameters = { ROOT: this.#root, TMP: this.#temporary, ...Object.fromEntries(hidden.map(({ path }, index) => [`DENY${index}`, path])) };
    const profile = [
      "(version 1)",
      "(allow default)",
      "(deny file-write*)",
      '(allow file-write* (subpath (param "ROOT")) (subpath (param "TMP")) (subpath "/private/tmp") (literal "/dev/null") (literal "/dev/tty") (regex #"^/dev/fd/"))',
      ...hidden.map((_, index) => `(deny file-read* (subpath (param "DENY${index}")))`),
      "(deny network*)",
      ...(proxy === undefined ? [] : [`(allow network-outbound (remote ip "localhost:${proxy}"))`]),
    ].join("\n");
    const proxied = proxy === undefined ? {} : Object.fromEntries(PROXY_VARIABLES.map((name) => [name, `http://${LOOPBACK}:${proxy}`]));
    return {
      file: SANDBOX_EXEC,
      args: ["-p", profile, ...Object.entries(parameters).flatMap(([name, value]) => ["-D", `${name}=${value}`]), shell, "-c", command],
      env: { ...env, ...proxied },
    };
  }
}
