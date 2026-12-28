import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DockerSandboxes } from "../src/index.js";

const HOST = "localhost";
const directory = mkdtempSync(join(tmpdir(), "beavory-certs-"));
const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: directory, stdio: "pipe" });
const pem = (name: string) => readFileSync(join(directory, name));
const HAS_OPENSSL = (() => {
  try {
    openssl("version");
    return true;
  } catch {
    return false;
  }
})();

/** Makes an authority and two certificates it signed, as the guide does. */
function certificates(prefix: string): void {
  openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=test-ca", "-keyout", `${prefix}ca-key.pem`, "-out", `${prefix}ca.pem`);
  for (const [name, extensions] of [["server", `subjectAltName=DNS:${HOST}\nextendedKeyUsage=serverAuth`], ["client", "extendedKeyUsage=clientAuth"]] as const) {
    writeFileSync(join(directory, "extensions.cnf"), extensions);
    openssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", `/CN=${name}`, "-keyout", `${prefix}${name}-key.pem`, "-out", "request.pem");
    openssl("x509", "-req", "-days", "1", "-in", "request.pem", "-CA", `${prefix}ca.pem`, "-CAkey", `${prefix}ca-key.pem`, "-CAcreateserial", "-extfile", "extensions.cnf", "-out", `${prefix}${name}.pem`);
  }
}

afterAll(() => rmSync(directory, { recursive: true, force: true }));

describe.runIf(HAS_OPENSSL)("Docker on another machine", () => {
  let server: ReturnType<typeof createServer>;
  let port: number;
  const mine = () => ({ host: HOST, port, ca: pem("ca.pem"), cert: pem("client.pem"), key: pem("client-key.pem") });

  beforeAll(async () => {
    certificates("");
    certificates("other-");
    // An engine without containers that, like dockerd with --tlsverify, accepts only certificates of its authority.
    server = createServer({ ca: pem("ca.pem"), cert: pem("server.pem"), key: pem("server-key.pem"), requestCert: true, rejectUnauthorized: true }, (_incoming, outgoing) => outgoing.end("[]"));
    await new Promise<void>((done) => server.listen(0, HOST, done));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  it("connects with certificates both sides accept, and with no others", async () => {
    expect(await new DockerSandboxes(mine()).list()).toEqual({ items: [] });
    const refused = { code: "SandboxEngineFailed", message: expect.stringContaining(`${HOST}:${port}`) };
    await expect(new DockerSandboxes({ ...mine(), cert: pem("other-client.pem"), key: pem("other-client-key.pem") }).list()).rejects.toMatchObject(refused);
    await expect(new DockerSandboxes({ ...mine(), ca: pem("other-ca.pem") }).list()).rejects.toMatchObject(refused);
  });

  it("rejects an incomplete or unusable address", () => {
    const { host, ca, cert, key } = mine();
    for (const options of [{ host }, { host, ca, cert }, { ca, cert, key }, { host: " ", ca, cert, key }, { host, port: 70_000, ca, cert, key }, { host, ca, cert, key: pem("other-client-key.pem") }, { host, ca, cert: "nonsense", key }, { host, ca, cert, key, socketPath: "/var/run/docker.sock" }])
      expect(() => new DockerSandboxes(options), Object.keys(options).join()).toThrow(expect.objectContaining({ code: "InvalidConfiguration" }));
  });
});
