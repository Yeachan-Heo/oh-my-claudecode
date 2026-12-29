---
name: stacked-delivery
description: "Deliver dependent changes as a stack of linked pull requests (PRs); receipts bound to base/head SHA; human lands bottom-up."
aliases: []
metadata:
  credits:
    stacked-delivery: pstack
    author: Lauren Tan
    url: "https://github.com/cursor/plugins/tree/main/pstack"
    port: pstack-claude
    port-author: Michael Denyer
    port-url: "https://github.com/michael-denyer/pstack-claude"
disable-model-invocation: true
omc-on-demand: true
---

# Stacked delivery

Use a stack when each change depends on the last and the user chose stacking.
PR 2 targets PR 1, and PR 3 targets PR 2. Use independent PRs for independent
changes. Use `execute` when the user wants one PR.

## Workflow

1. **Cut the stack.** Create one branch and PR per change within the user's
   existing authority. Link the parent and child in each PR description.
2. **Verify each layer.** Capture the repository identity, full base SHA,
   full head SHA, complete author IDs, and verifier ID before executing
   checks. Use a clean checkout of the committed head. Save each command,
   exit code, start and finish timestamps, and evidence artifact with its
   SHA-256 digest. Re-read the repository, base, head, and clean status after
   the checks. If any changed, rerun checks on the new snapshot.
3. **Record an exact-base/head receipt.** Follow the invocation below.
   A commit SHA is not a Git patch-id. V1 supports only `committed-head`
   receipts, not dirty working trees or patch-equivalent carry-forward.
   Keep review outcomes in the PR review thread, outside the verification
   ledger. A green gate or PR-check poll is not executed verification.
4. **Invalidate on change.** Any base or head SHA change requires newly
   executed checks and a new receipt for that layer. Retain the old receipt
   as history. Expired evidence also requires a new run. Do not reuse a
   receipt by changing its SHAs or recording timestamp. Patch-equivalent
   carry-forward remains unsupported until there is real build-equivalence
   proof.
5. **Land bottom-up.** The human lands PR 1. After the branch owner updates
   the remaining layers under separate authority, re-verify their new
   base/head pairs. This skill grants no merge, rebase, auto-rebase, push,
   force-push, or external-message authority.
6. **Report the stack.** List the parent links, exact base/head pairs,
   receipt freshness, self or non-author mode, executed commands, and
   evidence locations. Report stale, failed, or blocked layers as such.

## Sync a dependent layer

When a layer's parent PR merged or its base moved, run
`omc stack status --branch <layer> --prompt` (needs `OMC_TEAM_STACK_BASE=1`).
The command is read-only. It prints the lifecycle state (`upstream-merged-retarget`,
`upstream-updated-stale`, `upstream-blocked`, `up-to-date`, or `unknown`) and the
blockers. Only an open layer can be actionable; for a closed or unknown layer, the
command gives no sync prompt.

The printed prompt covers git status, fetch, rebase and retarget, tests, and a report
of the new head SHA. It asks the layer to rebase only after a human confirms the
prompt. Push, force-push, merge, and messaging authority stay with the human; the
skill's rules above still apply. Hand the prompt to the layer only after a human
confirms it. A changed head SHA invalidates earlier receipts for that layer.

Limit: when the parent branch is deleted after its PR merged, GitHub retargets the
layer to the default branch. The command then finds no parent PR and reports
`unknown`, so that case gets no retarget prompt. Retarget that layer by hand.

## Record and read a receipt

Use the installed package's `appendVerificationReceipt`,
`readVerificationReceipts`, and `assessVerificationReceipt` exports. All use
the existing ledger.
`defaultLedgerPath()` resolves the OMC state root, including `OMC_STATE_DIR`.
The writer retains the seven-column TSV header and existing lock. Do not
append raw rows or create another receipt store.

Prepare one JSON receipt from the completed run. The versioned shape is
`VerificationReceipt` in `src/features/verification-ledger/receipt.ts`.
Include `schemaVersion: 1`, `repositoryId`, `baseSha`, `headSha`,
`source: 'committed-head'`, `authorIds`, `verifierId`, `verificationMode`,
`verifiedAt`, a successful verification `verdict`, and nonempty `checks`.
Each check needs `command`, `executed: true`, `exitCode: 0`, `startedAt`,
`finishedAt`, and `evidence: { artifact, sha256 }`. Use full lowercase SHAs.
Use stable actor IDs for every author and coauthor, not shared role labels.
A `non-author` verifier must be absent from the complete author set. A
`self` verifier must be in that set. Self verification never satisfies a
non-author requirement.

Collect the workflow's required policy before you run its checks, from the
reviewed workflow definition. Pass it as JSON. The policy has
`requiredCommands`, a finite exact list of nonblank command strings, and an
optional nonempty `liveCommands` list. Never take the policy from the receipt
or derive it from the receipt's checks. When `liveCommands` is present, the
receipt must declare each command and the `live-ui-verified` verdict. That
verdict does not prove actor identity, command execution, or evidence bytes.

Run this from the verified repository root. Supply the receipt file, current
base ref, verifier ID, independently collected complete author IDs as JSON,
the evidence age limit in milliseconds, and the trusted policy JSON. Use the
same actor identities collected for the run. The repository identity below is
the real local Git common directory, shared by worktrees of the same
repository. Use this identity when preparing the receipt. No remote lookup is
required. Without an explicit plugin root, the script resolves the installed
package's exported `dist/index.js` entry and validates its package root.

```sh
node --input-type=module - "$RECEIPT_JSON" "$BASE_REF" "$VERIFIER_ID" "$AUTHOR_IDS_JSON" "$MAX_AGE_MS" "$TRUSTED_REQUIREMENTS_JSON" <<'NODE'
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const [file, baseRef, verifierId, authorIdsJson, age, requirementsJson] = process.argv.slice(2);
if (![file, baseRef, verifierId, authorIdsJson, age, requirementsJson].every(Boolean)) {
  throw new Error('receipt, base ref, verifier, authors, max age, and trusted requirements are required');
}
const requirements = JSON.parse(requirementsJson);
let root = process.env.CLAUDE_PLUGIN_ROOT || process.env.OMC_PLUGIN_ROOT;
if (!root) {
  for (const name of ['oh-my-claude-sisyphus', 'oh-my-claudecode']) {
    try {
      const candidate = dirname(dirname(fileURLToPath(import.meta.resolve(name))));
      const metadata = JSON.parse(readFileSync(join(candidate, 'package.json'), 'utf8'));
      if (metadata.name === name) { root = candidate; break; }
    } catch {}
  }
}
if (!root) throw new Error('cannot resolve installed OMC root; set OMC_PLUGIN_ROOT');
const api = await import(pathToFileURL(join(root, 'dist/features/verification-ledger/index.js')).href);
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
if (git('rev-parse', '--show-prefix')) {
  throw new Error('run from the repository root');
}
if (git('status', '--porcelain', '--untracked-files=normal')) {
  throw new Error('committed-head verification requires a clean checkout');
}
const current = {
  repositoryId: 'git-common-dir:' + realpathSync(git('rev-parse', '--path-format=absolute', '--git-common-dir')),
  baseSha: git('rev-parse', '--verify', '--end-of-options', baseRef + '^{commit}'),
  headSha: git('rev-parse', '--verify', 'HEAD^{commit}'),
  source: 'committed-head',
  authorIds: JSON.parse(authorIdsJson),
  verifierId,
  verificationMode: 'non-author',
  now: new Date().toISOString(),
  maxAgeMs: Number(age),
};
const receipt = JSON.parse(readFileSync(file, 'utf8'));
const incoming = api.assessVerificationReceipt(receipt, current, requirements);
if (!incoming.accepted) {
  throw new Error('incoming receipt rejected: ' + incoming.reason + (incoming.missingCommands.length ? ' missing ' + JSON.stringify(incoming.missingCommands) : ''));
}
const path = api.defaultLedgerPath();
await api.appendVerificationReceipt(path, receipt, current);
const history = await api.readVerificationReceipts(path);
let persisted;
for (let i = history.length - 1; i >= 0 && !persisted; i--) {
  const assessed = api.assessVerificationReceipt(history[i], current, requirements);
  if (assessed.accepted) persisted = assessed.receipt;
}
if (!persisted) throw new Error('no accepted non-author receipt for this exact base/head and trusted policy');
console.log(JSON.stringify(persisted));
NODE
```

Keep the receipt input and evidence in ignored artifact storage or outside
the checkout so those files do not make the verified source dirty. To record
self verification, explicitly use `verificationMode: 'self'` in both the
receipt and current facts. Label that result as self verification.

Before using a historical receipt, reconstruct current facts and assess it
with the same trusted policy. Freshness alone does not qualify a receipt.
`verificationReceiptFreshnessReason` still gives the binding rejection
reason. A successful append does not make future reads acceptable. A failed
layer blocks layers above it. Keep gate readiness and verification separate.

The receipt validates declared identities, check results, timestamps, and
evidence structure. The assessor compares exact command strings against the
policy the caller supplies and requires the live verdict when the policy has
live commands. It executes nothing. The receipt does not authenticate actors,
prove that a command ran, or check an artifact's contents or digest. The
verifier must run the commands and preserve that evidence. This is a
stronger native adaptation
of pstack's stacked-delivery contract. The original orch ledger executable
source was not located, so this does not claim upstream executable parity.

<!-- omc-native-guidance:playbooks:start -->
## Bundled playbooks
Catalog: `../map/playbooks/index.json` relative to this skill directory.
- `--playbook autopilot-stack`: read `../map/playbooks/autopilot-stack.md` (native owner `stacked-delivery`).
- `--playbook shipping`: read `../map/playbooks/shipping.md` (native owner `stacked-delivery`).
Direct Skill invocations must inspect the invocation arguments. A bare `--playbook ID` or `--playbook=ID` selects exactly one listed recipe. Quoted or escaped flags, backtick spans, and text after a bare `--` remain literal task text.
Read the selected resource as additional instructions before proceeding. Missing, unknown, conflicting, or wrong-owner selections are errors; do not fall back to the ordinary workflow. Without an explicit selector, keep the ordinary skill behavior.
Selection does not execute a workflow, change state, grant permissions, or provide approval. Preserve the requested scope and any --review restriction.
<!-- omc-native-guidance:playbooks:end -->
