#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 4 ]; then
  echo "Usage: bash test/boot.sh <node> <firecracker> <linux-kernel> <static-guest-init>" >&2
  exit 2
fi

boot=$(realpath "$(dirname "$0")/../src/boot.ts")
scratch=$(mktemp -d)
unit="beavory-sandbox-test-$$.service"
trap 'systemctl stop "$unit" 2>/dev/null || true; rm -r -- "$scratch"' EXIT
mkdir -p "$scratch/root/sbin" "$scratch/root/sys" "$scratch/root/dev"
install -m 0755 "$4" "$scratch/root/sbin/init"
mke2fs -q -F -t ext4 -d "$scratch/root" "$scratch/root fs.ext4" 64M
if ! "$1" "$boot" "$2" "$3" "$scratch/root fs.ext4" >"$scratch/serial.log" 2>&1; then
  tail -n 35 "$scratch/serial.log" >&2
  exit 1
fi
if ! grep -Fq 'Hypervisor detected: KVM' "$scratch/serial.log" || ! grep -Eq $'^BEAVORY_MICROVM_BOOT_OK\r?$' "$scratch/serial.log"; then
  tail -n 35 "$scratch/serial.log" >&2
  exit 1
fi
grep -Fm 1 'Linux version ' "$scratch/serial.log"
echo 'Guest init and child ran, the guest rootfs was read-only, and the only network interface was lo.'

touch "$scratch/root/hold"
mke2fs -q -F -t ext4 -d "$scratch/root" "$scratch/hold.ext4" 64M

wait_for_guest() {
  local runner="$1" log="$2"
  for ((attempt = 0; attempt < 100; attempt++)); do
    if grep -Fq 'BEAVORY_MICROVM_BOOT_OK' "$log" && [ -r "/proc/$runner/task/$runner/children" ]; then
      read -r vmm <"/proc/$runner/task/$runner/children" || true
      if [ -n "$vmm" ]; then
        return
      fi
    fi
    sleep .05
  done
  tail -n 35 "$log" >&2
  return 1
}

"$1" "$boot" "$2" "$3" "$scratch/hold.ext4" >"$scratch/timeout.log" 2>&1 &
runner=$!
wait_for_guest "$runner" "$scratch/timeout.log"
if wait "$runner" || ! grep -Fq 'microVM did not shut down in time' "$scratch/timeout.log" || kill -0 "$vmm" 2>/dev/null; then
  tail -n 35 "$scratch/timeout.log" >&2
  exit 1
fi
echo 'A guest that stayed up past the deadline was terminated and Firecracker was reaped.'

systemd-run --quiet --wait --pipe --collect --unit="$unit" \
  --property=Type=exec --property=KillMode=control-group --property=TimeoutStopSec=5s \
  "$1" "$boot" "$2" "$3" "$scratch/hold.ext4" >"$scratch/service.log" 2>&1 &
launcher=$!
runner=0
for ((attempt = 0; attempt < 100; attempt++)); do
  runner=$(systemctl show "$unit" --property=MainPID --value)
  if [ "$runner" -gt 0 ]; then
    break
  fi
  sleep .05
done
wait_for_guest "$runner" "$scratch/service.log"
systemctl kill --kill-whom=main --signal=SIGKILL "$unit"
if wait "$launcher" || kill -0 "$vmm" 2>/dev/null; then
  tail -n 35 "$scratch/service.log" >&2
  exit 1
fi
echo 'systemd stopped Firecracker after the Node runner was killed.'
