---
name: plan-attest
description: Show, clear or attest the approved text of a plan file; the attested hash is a local record, not your approval
argument-hint: "[--show | --clear] [--target root | --target <plan-id>]"
allowed-tools: Bash(omc plan attest *)
disable-model-invocation: true
level: 2
---

# Plan attest

Run `omc plan attest` with the arguments the user gave after `/plan-attest`, as given (they show as `ARGUMENTS:` when the skill loads); with none, run it bare. Report its output as it is. Run no other command and do not edit the plan.

- No argument: attest the only PRD under `.omc/plans/`. With several PRDs the command exits 2 and lists them; ask the user which one to pass.
- `--show`: print the attested hash and the status of the default plan, or of the `--target` plan: `none`, `match` or `changed`.
- `--clear`: remove the attested version of the default plan, or of the `--target` plan.
- `--target root`: the legacy brief, `.omc/ultragoal/brief.md`.
- `--target <plan-id>`: `.omc/ultragoal/plans/<plan-id>/brief.md`. An unknown id exits 2 and changes nothing.

The attested hash is a local record, not the user's approval. Ask the user before attesting a plan they have not read.
