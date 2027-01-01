---
name: verify-pr
description: "Deep verification of one pull request: run the PR code in a container, prove A/B against the base, check the artifacts, and publish the checked verdict only on an explicit request. Manual only; it runs untrusted code."
argument-hint: "<pr-number> --repo <owner/repo> [--execution container|vm|microvm|host] [--trust-pr-head] [--approval <permalink>] [--publish | --no-publish] [--watch]"
disable-model-invocation: true
---

# verify-pr

Use this skill when a maintainer asks for a deep check of one PR: does the PR change behave as claimed, in a
run that the PR cannot influence beyond its own container. This is evidence for humans. It never approves,
merges, or closes anything.

## Inputs

- `<pr-number>` and `--repo <owner/repo>`. The repository is always explicit; never infer it.
- `--execution <container|vm|microvm|host>` is required. `container` is the recommended value and runs the PR code in an isolated container.
  `vm` and `host` run it on this machine and need an approval; `microvm` runs the scenario in a microVM that OMC starts (`references/vm.md`) and needs an approval too. `vm` is the operator's declaration that this machine is a disposable virtual machine; OMC does not create or check that VM. Approval: `--trust-pr-head` (a maintainer decision made
  here) or `--approval <permalink>` (an approval comment that carries the round marker, as `references/hard-rules.md`
  describes, and whose author has write access).
- `--publish` posts the checked report as a PR comment; `--no-publish` (default) keeps it local.
- `--watch` registers the round with the watch gate before it is prepared. See `references/watch.md`.

Every subcommand refuses unless `OMC_ENABLE_VERIFY_PR=1` is set.

## Steps

1. `omc verify-pr prepare <n> --repo <owner/repo> --execution <mode> [--trust-pr-head | --approval <permalink>] --context-out <context.json> [--watch]`.
   Note the printed `round:` directory and `digest:`. Do not edit the round's `boundary.json` or `context.json`.
2. Container rounds only: `omc verify-pr start --context <context.json>`. `vm`, `microvm` and `host` rounds have no container: skip this step.
3. Run the PR's own checks with `omc verify-pr exec <round> -- <command ...>`, once per command, on the PR head
   and then on the base. In a `vm` or `host` round the command runs on this machine in the round's clone, and its log is
   written the same way. Assertions the harness counts go into `assertions.json`; see `references/artifact-contract.md`.
   The counts are your own record: the checker checks them against each other and against the report, not against the exec logs.
   MicroVM rounds run one scenario script in both checkouts: `omc verify-pr exec <round> --execution microvm --context <context.json>
   --script <scenario.sh> --config <vm.json>`; see `references/vm.md`. A VM log is the PR's own output: the scenario runs in
   the guest with the client's rights and can send a result itself, so read the limits in `references/vm.md` before relying on it.
4. Write `report.md`, `verdict.txt`, `assertions.json`, `boundary.json` (for container rounds the gate writes it), and
   `mutations.json` when the report claims per-commit coverage. Method and the A/B rules: `references/method.md`.
5. `omc verify-pr scan <round> --context <context.json>` must exit 0. Secret-like text in `logs/` is printed as a warning and does not fail the scan. Then `omc verify-pr check <round> --context <context.json> --context-sha256 <digest>`.
   A refused check is a finding about the round, not a reason to edit the artifacts.
6. Publish only with `--publish`: `omc verify-pr publish <round> --context <context.json> --digest <digest>`.
   Publish refuses when a posted artifact (anything outside `logs/`) holds secret-like text (in a PNG, only the narrow credential shapes listed under Limits, and only outside the compressed picture data), when the round directory is not the one the context names,
   when the PR is no longer open or its head moved, when a comment appeared after the round's snapshot, and when the public boundary rules refuse the report, the comment body or an evidence name or address (they run only with `OMC_PUBLIC_BOUNDARY=1`).
   Before `--publish` with PNG evidence, open every file in `evidence/` and look at it: the picture itself is not checked.
   With `--no-publish`, stop after the check and report the round directory.
   A round prepared with `--watch` is marked in the watch gate after it: `omc verify-pr watch-gate <n> --repo <owner/repo> --complete <head-sha>`
   once it is posted or finished. If the round is refused or aborted, `--release` gives its head back so the gate resyncs it.
7. Run `omc verify-pr stop <round>` when the round is finished. It removes the container of a container round; a `vm`, `microvm`, `host`
   or `waived` round has none to remove.

## Verdicts

Exactly one of `merge-ready`, `findings`, `blocked`, `inconclusive`, on the first line of `report.md` as
`**Verdict: <word>**`. `merge-ready` needs zero failed assertions. `findings` and `blocked` need a failure attributed to
`pr`. Any `harness` or `environment` failure makes the verdict `inconclusive`. Details: `references/hard-rules.md`.

## Limits

The container is process enforcement, not a system boundary: the PR code runs as the same user inside a container
that holds the PR clone and a nonce file. Its network is not restricted: the PR code can reach the internet, the local
network and host services bound to the bridge address. Say both in the report whenever the verdict depends on the container.

The posted comment is the report, then the PNG evidence when an assets repository is set, then a footer naming the verified
head, the OMC version and the skill digest. Terminal output is not posted. Each PNG in `evidence/` is uploaded to the assets
repository and branch and linked from the comment. The PNG check reads the text chunks and the bytes after IEND, not the picture data (IDAT, fdAT) and not the pixels. It matches
only the narrow shapes of credentials: private key blocks, passwords in URLs, Authorization and Cookie headers, bearer tokens,
password flags of common commands, tokens with a known prefix (sk-, ghp_, glpat-, xox, AKIA...), JWTs, and environment
assignments whose upper-case name holds KEY, TOKEN, SECRET, PASSWORD or CREDENTIAL. A password in another form, such as
`password: abc` in a text chunk, passes. A token or private code that shows in a screenshot is uploaded unless you remove the file. Set them with `verifyPr.assetsRepo` and `verifyPr.assetsBranch` in the user
config, or with `OMC_VERIFY_ASSETS_REPO` and `OMC_VERIFY_ASSETS_BRANCH`; the variables win. Without both, nothing is uploaded and
the comment lists the PNG names only. A failed upload stops the publish, and nothing is posted.

## References

- `references/artifact-contract.md`: the files a round must contain and their shapes.
- `references/method.md`: A/B cells, expected failures, the mutation matrix.
- `references/container.md`: the container recipe and what it does not protect against.
- `references/vm.md`: the VM recipe, its run config, the guest image contract, and what was not tested on hardware.
- `references/java-container.md`: the Java profile for Maven PRs: a seeded repository per arm and the offline battery (waived rounds).
- `references/watch.md`: the watch gate, the Monitor loop, and its operations.
- `references/hard-rules.md`: the rules the checker enforces and the rules it cannot.
