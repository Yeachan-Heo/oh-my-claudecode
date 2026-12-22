---
name: verify-pr
description: "Deep verification of one pull request: run the PR code in a container, prove A/B against the base, check the artifacts, and publish the checked verdict only on an explicit request. Manual only; it runs untrusted code."
argument-hint: "<pr-number> --repo <owner/repo> [--execution container|vm|host] [--trust-pr-head] [--approval <permalink>] [--publish | --no-publish] [--watch]"
disable-model-invocation: true
---

# verify-pr

Use this skill when a maintainer asks for a deep check of one PR: does the PR change behave as claimed, in a
run that the PR cannot influence beyond its own container. This is evidence for humans. It never approves,
merges, or closes anything.

## Inputs

- `<pr-number>` and `--repo <owner/repo>`. The repository is always explicit; never infer it.
- `--execution container` (default and recommended) runs the PR code in an isolated container.
  `vm` and `host` run it on this machine and need an approval: `--trust-pr-head` (a maintainer decision made
  here) or `--approval <permalink>` (an approval comment that carries the round marker and whose author has write access).
- `--publish` posts the checked report as a PR comment; `--no-publish` (default) keeps it local.
- `--watch` registers the round with the watch gate before it is prepared. See `references/watch.md`.

Every subcommand refuses unless `OMC_ENABLE_VERIFY_PR=1` is set.

## Steps

1. `omc verify-pr prepare <n> --repo <owner/repo> --execution <mode> [--trust-pr-head | --approval <permalink>] --context-out <context.json> [--watch]`.
   Note the printed `round:` directory and `digest:`. Do not edit the round's `boundary.json` or `context.json`.
2. Container rounds only: `omc verify-pr start --context <context.json>`.
3. Run the PR's own checks with `omc verify-pr exec <round> -- <command ...>`, once per command, on the PR head
   and then on the base. Assertions the harness counts go into `assertions.json`; see `references/artifact-contract.md`.
   The counts are your own record: the checker checks them against each other and against the report, not against the exec logs.
   VM rounds run one scenario script in both checkouts: `omc verify-pr exec <round> --execution vm --context <context.json>
   --script <scenario.sh> --config <vm.json>`; see `references/vm.md`. A VM log is the PR's own output: the scenario runs in
   the guest with the client's rights and can send a result itself, so read the limits in `references/vm.md` before relying on it.
4. Write `report.md`, `verdict.txt`, `assertions.json`, `boundary.json` (for container rounds the gate writes it), and
   `mutations.json` when the report claims per-commit coverage. Method and the A/B rules: `references/method.md`.
5. `omc verify-pr scan <round>` must exit 0. Then `omc verify-pr check <round> --context <context.json> --context-sha256 <digest>`.
   A refused check is a finding about the round, not a reason to edit the artifacts.
6. Publish only with `--publish`: `omc verify-pr publish <round> --context <context.json> --digest <digest>`.
   With `--no-publish`, stop after the check and report the round directory.
7. Stop the container with `omc verify-pr stop <round>` when the round is finished.

## Verdicts

Exactly one of `merge-ready`, `findings`, `blocked`, `inconclusive`, on the first line of `report.md` as
`**Verdict: <word>**`. `merge-ready` needs zero failed assertions. `findings` and `blocked` need a failure attributed to
`pr`. Any `harness` or `environment` failure makes the verdict `inconclusive`. Details: `references/hard-rules.md`.

## Limits

The container is process enforcement, not a system boundary: the PR code runs as the same user inside a container
that holds the PR clone and a nonce file. Say so in the report whenever the verdict depends on the container.
The posted comment is the report with a footer. Terminal output and PNG evidence are not part of it yet: the helpers
that render them exist, but `publish` does not call them.

## References

- `references/artifact-contract.md`: the files a round must contain and their shapes.
- `references/method.md`: A/B cells, expected failures, the mutation matrix.
- `references/container.md`: the container recipe and what it does not protect against.
- `references/vm.md`: the VM recipe, its run config, the guest image contract, and what was not tested on hardware.
- `references/watch.md`: the watch gate, the Monitor loop, and its operations.
- `references/hard-rules.md`: the rules the checker enforces and the rules it cannot.
