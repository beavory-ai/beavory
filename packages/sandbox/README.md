# @tessar/sandbox

Linux microVM sandbox for Tessar, built on Firecracker and KVM. **In development:**
this package is private and has no public API yet. It currently contains only the
boot runner from phase 1 of the sandbox plan. See
[Workspace, Sandbox and Code Mode](../../docs/workspace-sandbox-code-mode.md#linux-microvm-sandbox)
for the design and the planned guest service.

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
