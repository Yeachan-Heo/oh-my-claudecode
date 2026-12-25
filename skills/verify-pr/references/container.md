# Container recipe

`omc verify-pr start --context <context.json>` builds the run with `buildContainerRunArgv` from `src/team/container-launch.ts`:

- `--cap-drop ALL`, `--security-opt no-new-privileges`, `--user <uid>:<gid>`, image `node:22-bookworm`, command `sleep infinity`.
- The container runs in the background (`run -d`) until `stop` removes it. `run` has a 10 minute limit, which includes the first pull of the image; after it the container is removed by name and `start` fails. Pull the image beforehand on a slow link.
- Podman also gets `--http-proxy=false`, so the host proxy variables stay out of the container, and no `--userns=keep-id` for a root caller.
- One mount: the PR clone at its own path, read-write. Nothing else; no runtime socket and no privileged mode.
- Environment: `PATH`, `LANG`, `CI=1` and `HOME=/tmp/home`. No `ANTHROPIC_*`, `GH_TOKEN`, `GITHUB_TOKEN` or `*_API_KEY` is passed, and the docker client itself is started without them.
- The nonce: 32 random bytes written to `$HOME/.omc-verify-nonce` through stdin. The host keeps only its SHA-256 in `boundary-gate.json`.

`exec` checks the nonce in the container against the gate before every command. A changed nonce refuses the exec.
The output is wrapped in `logs/exec-<n>.log` with a time limit. The limit runs inside the container as `timeout -k 5 <sec>`,
so the command itself is stopped; a timed-out command exits 124. A runtime error (for example an output buffer overflow)
exits 125 and the log says so.

What this does not protect against: the PR code runs in the same container as the nonce and can read it. The container
limits what the PR can reach on the host; it does not isolate a hostile kernel exploit. Treat a container verdict as
process enforcement and say so in the report.

Requires docker or podman and `gh` on PATH. The step is exercised in tests with fake `docker` and `gh` executables only.
