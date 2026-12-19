---
name: blue-green-deploy
description: Blue/green deploy procedure for a project with a two-colour, zero-downtime deploy script. Read-only preflight, a swap and a rollback that the operator runs, and post-swap health checks. The agent prints deploy commands for the operator and never runs a swap or rollback itself. Requires the project's own deploy script; this skill does not replace it.
argument-hint: "[--status | --rollback | --target-commit <sha>]"
disable-model-invocation: true
---

<!-- Adapted from loom (Apache-2.0): .claude/skills/loom-deploy/SKILL.md -->

# Blue/green deploy

This skill drives a two-colour deploy through the project's own deploy script: an idle colour builds and boots, the proxy swaps to it, and the old colour stops. The skill is procedure, not a sandbox. Prose cannot block a command, so the deny rules come first.

## Input

Before the first run:

1. Merge `references/deny-rules.json` into the project's `.claude/settings.json` under `permissions.deny`, replacing `redeploy.sh` with the deploy script's name. Do not run anything until this is done.
2. Ask once for the deploy script name and the health-check address. Use the answers for `<deploy-script>` and `<health-url>` below.

If the project has no deploy script, refuse and say so. Never invent a script name or a health endpoint.

Modes:

- no argument: run section 1, then print the section 2 commands for the operator.
- `--status`: print the script's status command for the operator (read-only).
- `--rollback`: print the section 4 commands for the operator.
- `--target-commit <sha>`: pin the deploy to a full 40-character commit SHA (section 2).

Rules in every mode:

- The agent never runs a swap or a rollback. Those commands are preceded by the line `Operator runs:`; the agent waits for the operator's result.
- Preflight is read-only.
- Never start throwaway containers with the deployment's names. A cleanup of a throwaway container can stop production.

## 1. Preflight

The agent runs these read-only git checks:

```bash
git status --short                                   # tracked edits ship with the build: each one is a question
git fetch -q && git log --oneline HEAD..@{upstream}  # commits this deploy brings
```

The deny rules block the agent from the deploy script and from `docker compose`. The operator runs these and pastes the output:

Operator runs:

```bash
<deploy-script> --status                                    # which colour serves, which build, which is idle
docker compose --env-file .env -f <compose-file> config -q  # broken configuration fails here, not mid-swap
```

- Another deploy is running (an idle colour starting, a held lease, an announced cut): wait. Two swaps at once can leave the proxy on a colour that is about to stop.
- Read the incoming commits. New migrations must be additive, because the new colour applies them at boot while the old one still serves. New settings need values in the environment file; check them before the swap.
- A tracked edit that is not in the incoming commits is a question for the operator. Stop until it is answered.
- With `--target-commit <sha>`, the source checkout must be clean and at that full SHA. Otherwise stop.

## 2. Swap

Operator runs:

```bash
<deploy-script>                           # builds and boots the idle colour, waits for healthy, ready and no pending schema, swaps the proxy, stops the old colour
<deploy-script> --target-commit <full-sha> # same, pinned to a clean checkout at that commit
```

The script refuses to swap when the idle colour is unhealthy or not ready, a provider is degraded, or the embedding width does not match. Ask the operator for the script's last error line. Never suggest a force flag.

Both colours serve the new schema for a moment. That is safe only when every change follows the project's rolling-upgrade rules; confirm this in section 1 before the swap.

## 3. After the swap

Agent runs the read-only health check:

```bash
curl -s <health-url> | jq '{status, build_commit, ready: .readiness.ready, schema: .schema.pending}'
```

Adjust the field names to the health payload the project exposes. Then the operator checks the logs:

Operator runs:

```bash
docker logs --since 5m <serving-container> 2>&1 | grep -iE 'error|traceback' | tail
```

- `build_commit` must be the commit the operator meant to deploy. If it is not, stop and report.
- `schema.pending` must be empty. A pending schema change means the swap is not finished.
- Watch the error rate and latency for the first minutes. A dependency restarting at the same moment slows writes without a code cause; check it before blaming the deploy.
- Do not start another deploy in the same minutes. The next decision belongs to the operator.

## 4. Rollback

Operator runs:

```bash
<deploy-script> --rollback   # the previous colour restarts on its previous image and takes the traffic
```

The current colour keeps running until the operator confirms the rollback and stops it with the command the script prints. Rows the new build wrote stay in place. Rollback needs no schema step when the migrations were additive. If they were not, stop: the operator decides how to restore the data.

## Stop conditions

Stop and report, without running anything, when:

- the deploy script name or the health address is missing;
- preflight finds a running deploy, an unexplained tracked edit, or a non-additive migration;
- the health payload shows a build other than the intended one or a pending schema change.
