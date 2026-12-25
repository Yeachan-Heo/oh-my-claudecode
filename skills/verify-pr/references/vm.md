# VM rounds

`--execution microvm` runs the scenario script in a microVM instead of a container. Approval is needed as for `host`
(`--trust-pr-head` or `--approval <permalink>`), and `prepare` refuses the round without it.

## Run config

`omc verify-pr exec <round> --execution microvm --context <context.json> --script <scenario.sh> --config <vm.json> [--timeout <seconds>]`

In a VM `exec` takes no command: the `--script` file is the command, run once in head and once in base. A command
given with `--execution microvm` is refused.

`vm.json` keys (unknown keys are refused):

- `vmm`: `firecracker` (Linux with KVM). vfkit is not supported: its argv gave no root device, so the image could not boot.
- The VMM is looked up on the absolute entries of the host PATH only; a relative PATH entry is skipped. There is no `binary` key.
- The config file, `kernel`, `rootfs` and the VMM must not really lie in the rounds directory (so not in any round or round clone) or in any working tree of the repository (symlinks and `/proc/self/cwd` aliases are followed): the PR code writes there, so such a path is refused.
- `kernel`, `rootfs`: absolute paths to the guest kernel and the guest root image.
- `vcpus` (default 2), `memMiB` (default 1024), `guestCid` (default 3).
- `timeoutSec` (default 600, at most 3600): the limit for each scenario run, head and base alike. The host puts it in the
  manifest and the guest enforces it. `--timeout` on the command line overrides it.
- The round deadline is 2 × `timeoutSec` + 300 s. It covers boot, the bundle transfer, the two checkouts and both runs.
  A round past it is refused and its VMM is killed.
- `maxBundleBytes`: optional; capped at 512 MiB.
- `entropyHex`: optional fixed 64-hex entropy. With it the manifest, its `runId` and its digest are the same in every
  round for the same bundle.
- `manifestSha256`: optional pin of the canonical manifest digest. A mismatch refuses the round before the VMM starts.
  The digest of each round is written in its logs (`manifest-sha256:`) and printed by `exec`.
  The old `trustedInputDigest` key is an error.

## What the VMM gets

The VMM process gets `PATH` as its only environment variable. Firecracker boots from a config file with one read-only
root drive and one vsock device, and no network interface and no shared directory.

## Guest image contract

The image is built by the user. It needs `python3`, `git` and `sh`. Its init must run, once per round:

`python3 /opt/omc/verify-pr-vm-guest.py run --input vsock:2:5000 --output vsock:2:5001 --work /tmp/verify`

then `reboot`, not `poweroff`: the Firecracker process ends with the reboot. The ports 5000 (inputs) and 5001 (output)
are fixed by the host. The guest needs no network.

`/tmp` must be a writable tmpfs that init mounts fresh at every start. Size it for the bundle and for two checkouts of
the repository. The root drive is read-only, and the guest client writes only under `--work`.

The guest client refuses a manifest with an unknown field, a bundle above 512 MiB, a truncated frame, a bad `OK`
header, trailing bytes, or a wrong SHA-256, and promotes nothing when it refuses.

## Guest runs

Each scenario run gets its own process group, which is killed when the run ends, its own HOME and TMPDIR, and its output
in a file. Only the last 4 MiB of a log are returned; a cut log says so on its first line. The base checkout is made
after head has finished. Before base starts, the guest checks again that the bundle and the scenario script are the
ones the manifest and the first read gave; a change stops the round instead of being run silently.

## Results

For each exec the host writes `logs/exec-N-head.log` and `logs/exec-N-base.log` into the round. N counts from 1 within
the round, and an earlier exec's logs are never overwritten. Each log has the scenario's output, a `manifest-sha256:`
line and an `exit N` line. A run past its limit exits 124, and its log ends with `timed out after <N>s`.
The command exits 0 once both logs are written; the verdict is the checker's job, as for containers.

## Limits of the evidence

- The scenario is the PR's code. It runs in the guest with the same rights as the guest client, so it can connect to
  the output port and send a result of its own, before or instead of the client. The VM logs are the PR's own output,
  not an independent record of the run.
- The host accepts the first valid output frame on the output port. The frame is not bound to the manifest.
- Head and base share one guest. They are isolated by process group, home, temporary directory and checkout order, and
  the bundle and the script are checked again before base runs. Any other change head makes to the guest is not contained.

## Not verified

Firecracker was tested only with a fake VMM on PATH and the real guest client over UDS. Nothing was run on KVM.
A round on real hardware must be reported as "not tested on KVM" until someone runs it.
