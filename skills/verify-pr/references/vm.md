# VM rounds

`--execution vm` runs the scenario script in a microVM instead of a container. Approval is needed as for `host`
(`--trust-pr-head` or `--approval <permalink>`), and `prepare` refuses the round without it.

## Run config

`omc verify-pr exec <round> --execution vm --context <context.json> --script <scenario.sh> --config <vm.json>`

`vm.json` keys (unknown keys are refused):

- `vmm`: `firecracker` (Linux with KVM) or `vfkit` (macOS).
- `binary`: optional absolute path to the VMM; otherwise the name is looked up on the host PATH.
- `kernel`, `rootfs`: absolute paths to the guest kernel and the guest root image.
- `vcpus` (default 2), `memMiB` (default 1024), `guestCid` (default 3), `timeoutSec` (default 600).
- `maxBundleBytes`: optional; capped at 512 MiB.
- `entropyHex`: optional fixed 64-hex entropy; a fixed value makes the manifest reproducible.
- `manifestSha256`: optional pin of the canonical manifest digest. A mismatch refuses the round before the VMM starts.
  The old `trustedInputDigest` key is an error.

## What the VMM gets

The VMM process gets `PATH` as its only environment variable. Firecracker boots from a config file with one read-only
root drive and one vsock device, and no network interface and no shared directory. vfkit gets a block device and two
vsock devices.

## Guest image contract

The image is built by the user. It needs `python3`, `git` and `sh`. Its init must run, once per round:

`python3 /opt/omc/verify-pr-vm-guest.py run --input vsock:2:5000 --output vsock:2:5001 --work /tmp/verify --timeout 600`

then power off. The ports 5000 (inputs) and 5001 (output) are fixed by the host. The guest needs no network.
The guest client refuses a manifest with an unknown field, a bundle above 512 MiB, a truncated frame, a bad `OK`
header, trailing bytes, or a wrong SHA-256, and promotes nothing when it refuses.

## Results

The host writes `logs/head.log` and `logs/base.log` into the round, each with the scenario's output and an `exit N`
line. The command exits 0 once both logs are written; the verdict is the checker's job, as for containers.

## Not verified

The Firecracker path and the vfkit argv were tested only with a fake VMM on PATH and the real guest client over
UDS. Nothing was run on KVM or on Apple hardware. A round on real hardware must be reported as
"not tested on KVM" (or "not tested on vfkit") until someone runs it.
