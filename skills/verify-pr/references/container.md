# Container recipe

`omc verify-pr start --context <context.json>` builds the run with `buildContainerRunArgv` from `src/team/container-launch.ts`:

- `--cap-drop ALL`, `--security-opt no-new-privileges`, `--user <uid>:<gid>` (with podman also `--userns=keep-id`, left out when the caller is root), image `node:22-bookworm`, command `sleep infinity`.
- The container runs in the background (`run -d`) until `stop` removes it. `run` has a 10 minute limit, which includes the first pull of the image; after it the container is removed by name and `start` fails. Pull the image beforehand on a slow link.
- Podman also gets `--http-proxy=false`, so the host proxy variables stay out of the container.
- One mount: the PR clone at its own path (at `/workspace` on a Windows host), read-write. Nothing else; no runtime socket and no privileged mode.
- Environment: `LANG`, `CI=1` and `HOME=/tmp/home`; `PATH` is the image's own. No `ANTHROPIC_*`, `GH_TOKEN`, `GITHUB_TOKEN` or `*_API_KEY` is passed, and the docker client itself is started without them.
- The nonce: 32 random bytes written to `$HOME/.omc-verify-nonce` through stdin. The host keeps only its SHA-256 in `boundary-gate.json`.
- Network: the recipe passes no `--network`, so the container uses the runtime's default network and outbound access is not restricted.

`exec` checks the nonce in the container against the gate before every command. A changed nonce refuses the exec.
The output is wrapped in `logs/exec-<n>.log` with a time limit. The limit runs inside the container as `timeout -k 5 <sec>`,
so the command itself is stopped; a timed-out command exits 124. A runtime error (for example an output buffer overflow)
exits 125 and the log says so.

`vm` is the operator's declaration that this machine is a disposable virtual machine; OMC does not create or check it. The consent record of a `microvm`, `vm` or `host` round is written by `prepare` to the user's global OMC state directory, outside every repository, so `exec` and `stop` find it from any working directory and no file of the PR can place one. `exec` runs only a round whose record and `boundary.json` match its approval. That stops a round that was not prepared, or one changed inside the round; it does not stop code that already runs on this machine as the operator.

A `microvm`, `vm` or `host` round has no container. `start` refuses it and `stop` removes only the round's own `home/`. An ordinary `exec` refuses a `microvm` round, whose scenario runs only through `exec --execution microvm`. `exec` runs the command on this machine
in the round's `clone/`, with only `PATH`, `LANG` and `CI=1` from the host environment and `HOME` set to the round's own `home/`. The time limit is enforced by the host on the whole process group
(SIGKILL, exit 124), not by `timeout` inside a container. Its log is `logs/exec-<n>.log` without a `container-nonce` line; the mount,
network and nonce rules above do not apply to it.

What this does not protect against: the PR code runs in the same container as the nonce and can read it. The container
limits what the PR can reach on the host and does not restrict its network; it does not isolate a hostile kernel exploit. Treat a container verdict as
process enforcement and say so in the report.

Requires docker or podman and `gh` on PATH. The step is exercised in tests with fake `docker` and `gh` executables only.
