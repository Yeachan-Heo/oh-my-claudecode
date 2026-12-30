---
name: pr
description: "Draft a PR body or description from OMC paper trail: proof visual, reversibility, glossary."
metadata:
  credits:
    summary-visuals: show-me
    author: Dex Horthy
    organisation: Humanlayer
    url: "https://github.com/humanlayer/skills/blob/main/plugins/show-me/skills/show-me/SKILL.md"
    merge-danger: mattpocock/skills
    merge-danger-url: "https://github.com/mattpocock/skills"
disable-model-invocation: true
omc-on-demand: true
---

# PR Body

When work lands behind a review, the PR body is the one artifact a reviewer outside the session reads. Everything it needs already exists in the paper trail — this skill assembles it and adds nothing that was not already established. The summary-visual discipline is inspired by show-me (credited in the frontmatter).

## Template

```markdown
## Summary
<one-line claim, then the smallest visual that proves it>

## Evidence
- **Before:** <output / failing check>
  **After:** <output / passing check>

## Reversibility
<Rollback: cheap via <mechanism> | expensive because <reason>>
<Blast radius: one line>
```

## Sections

### Summary

State the change in one sentence, then show the smallest view that makes the point. Match the visual to the change:

- logic or an algorithm → pseudocode
- runtime control flow → a call tree
- UI structure → a component tree
- file responsibility or a broad refactor → a shallow file tree
- component interaction or data flow → a Mermaid diagram
- the delta itself → a diff shaped like the change (component, layout, call tree, or state machine)

Show the whole block only when most of it is new, omitted context would hide ownership, or the reviewer needs a copyable target shape. One visual usually suffices; never all forms.

### Evidence

Consume the verify protocol's output — BUILD, TEST, LINT, FUNCTIONALITY evidence, freshness rule inherited. Present before/after pairs: the exact check that failed before and passes after, quoted from the output itself. When the change is visual, prefer a captured screenshot; `qa-tester` can drive the runtime for one. Never re-collect evidence here and never claim evidence the verify pass did not produce.

Attaching evidence files to the PR (uploads, switches, exit codes, blockers): see `attachments.md` in this directory.

### Reversibility

Run the ADR test on the diff itself — the same three questions launch applies to decisions: hard to reverse? surprising without context? the result of a real trade-off? A no on all three is a cheap rollback: say by what mechanism (revert the merge, toggle the flag). Any yes means an expensive rollback: say why. Classify the door first: a two-way door (undo is cheap and ordinary) needs no ceremony beyond naming the undo; a one-way door says so explicitly and names what makes the step irreversible. Link the ADR when the change implements or touches one. Close with the blast radius in one line — what else this change can move.

### Language

Terms come from `GLOSSARY.md` where a glossary exists (legacy yards not yet migrated keep it in `CONTEXT.md`). The PR is read outside the session; the glossary is the only vocabulary the reader shares with it.

## Mode `--to-merge <nr>`

Runs only when the user passes `--to-merge <nr>`. It never merges on its own.

1. Draft the PR text with the template above and show it.
2. Check the pull request head locally (`git rev-parse HEAD` must equal the head of the pull request) and review that head. Record the review as the merge-gate skill describes.
3. Run the gate with checks: `node ${CLAUDE_SKILL_DIR}/../merge-gate/scripts/merge-gate.mjs <nr> --checks`. Show its `decision`, `reasons` and `checks`.
4. Ask the user whether to merge. Stop there and wait for the answer.
5. Only after a yes, and only with `OMC_PR_MERGE=1`: `OMC_PR_MERGE=1 node ${CLAUDE_SKILL_DIR}/../merge-gate/scripts/merge-gate.mjs <nr> --checks --execute`. Without a yes, do not run step 5.

## Triggers

- launch Phase 5, when the platform reviews through PRs: the completion report carries a PR body drafted by this skill.
- Any session that opens or materially updates a PR.

## Output

- The PR body, ready to paste
- The paper-trail pointers it relies on (verify evidence, ADRs, spec)

<!-- omc-native-guidance:playbooks:start -->
## Bundled playbooks
Catalog: `../map/playbooks/index.json` relative to this skill directory.
- `--playbook opening-a-pr`: read `../map/playbooks/opening-a-pr.md` (native owner `pr`).
Direct Skill invocations must inspect the invocation arguments. A bare `--playbook ID` or `--playbook=ID` selects exactly one listed recipe. Quoted or escaped flags, backtick spans, and text after a bare `--` remain literal task text.
Read the selected resource as additional instructions before proceeding. Missing, unknown, conflicting, or wrong-owner selections are errors; do not fall back to the ordinary workflow. Without an explicit selector, keep the ordinary skill behavior.
Selection does not execute a workflow, change state, grant permissions, or provide approval. Preserve the requested scope and any --review restriction.
<!-- omc-native-guidance:playbooks:end -->
