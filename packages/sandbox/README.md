# @tessar/sandbox

Sandboxes for the commands Tessar agents run. The package defines the `Sandbox`
interface, ships `LocalSandbox`, and provides a conformance suite for sandboxes
you write yourself. Tessar covers only some isolation needs; any class that
implements `Sandbox` and passes `sandboxConformance` can be used instead.

```ts
import { LocalSandbox } from "@tessar/sandbox";

const sandbox = new LocalSandbox({ root: "/path/to/project", allowedDomains: ["registry.npmjs.org"] });
await sandbox.start();
const child = await sandbox.spawn("sh", { args: ["-c", "npm test"] });
console.log(await new Response(child.stdout).text(), await child.exited);
await sandbox.close();
```

`LocalSandbox` (`isolation: "process"`, `location: "local"`) runs on Linux with
bubblewrap and on macOS with `sandbox-exec`; elsewhere its constructor throws
`InvalidConfiguration`. Commands write only to `root` and the temporary directory,
have no network except `allowedDomains` through an HTTP proxy, and cannot read
`denyRead` paths, the default secret list (`~/.ssh`, `~/.aws`, `~/.docker`, ...)
or `.env*` files at the top of `root`. On Linux each command gets its own empty
temporary directory (files there do not outlive the command), and `/run`,
`/var/run` and `/mnt/wslg` are hidden so host sockets (Docker, D-Bus, ssh-agent,
WSL interop) are out of reach. Unix sockets elsewhere under your home directory
stay reachable unless they are in the deny list (`~/.docker`, which holds Docker
Desktop's socket, is); add their paths to `denyRead`. Commands get only the base
environment (`PATH`, `HOME`, locale, ...) plus the `env` you pass. A process
killed by a signal reports exit code 128 + the signal number. `kill()` stops the whole process tree.

Check your own sandbox with the public suite (Vitest):

```ts
import { sandboxConformance } from "@tessar/sandbox/testing";

sandboxConformance("MySandbox", ({ root, denyRead }) => new MySandbox({ root, denyRead }));
```

The package also holds the Firecracker boot runner from phase 1 of the microVM
plan. It is not exported. See
[Workspace, Sandbox and Code Mode](../../docs/workspace-sandbox-code-mode.md#linux-microvm-sandbox)
for that design.

## Boot runner

`src/boot.ts` boots one guest and waits for it to shut down. It requires Linux
x86_64 with access to `/dev/kvm` and Node.js 24.22.1 or newer:

```sh
node src/boot.ts <firecracker> <linux-kernel> <rootfs.ext4>
```

The guest has 1 vCPU, 128 MiB RAM, a read-only root filesystem and no network
device. Serial output goes to stdout. The runner kills Firecracker if the guest is
still running after 15 seconds. It exits with 2 for bad usage and 1 for errors.

## Tests

`test/boot.test.ts` runs with the repository's `pnpm test` on any host and checks
the usage and artifact errors. `test/boot.sh` boots real guests and needs a KVM
host, `mke2fs` and systemd:

```sh
bash test/boot.sh <node> <firecracker> <linux-kernel> <static-guest-init>
```

Build `<static-guest-init>` from `test/fixtures/init.rs` as a static Linux binary,
for example with the `x86_64-unknown-linux-musl` Rust target.
