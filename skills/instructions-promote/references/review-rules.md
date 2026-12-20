# Reviewing the instructions PR

The PR changes only the block between `<!-- omc:instructions:start -->` and `<!-- omc:instructions:end -->` in the instruction file. Each line is one rule and ends with its id, `<!-- omc:<id> -->`.

## Decisions

- **Decline a rule:** delete its line from the PR and merge the rest. omc does not offer that rule again until its line is put back on the instruction branch. The decline is written to `.omc/instructions-decisions.json` on the machine that runs `plan`.
- **Accept a declined rule:** put its line back on the instruction branch (in the open PR, or in a new PR after a closed one). The decline is dropped on the next `plan`, whether the rule was declined from the PR's lines or by a closed PR.
- **Decline everything in the PR:** close it without merging. The closed-PR workflow posts the ids of the rules the PR added (not the rules that were already in the base file) as a comment marker. A marker counts only when the comment comes from the trusted login (`OMC_INSTRUCTIONS_BOT`, default `github-actions`). Such a decline lasts until the line is put back, as above.
- **Merge:** the rules become part of the instruction file. Nothing is declined.

## Before merging

- Read each rule. Rules are text that every agent will load; treat them as code.
- Check that no rule holds a secret. Masked tokens (`ghp_****`) mean the source directive had one: remove it from the memory with `omc memory directives remove <id>`.
- A person's commit on the branch stops omc while its PR is open. After the PR is closed or merged, by merge commit, squash or rebase, the next `propose` starts a fresh branch from the base; no branch deletion is needed.

## Ids

Directive rules use the directive id (`dir-` plus eight hex digits, or the id the memory gives it), so editing the directive keeps its id. Manual notes use `note-` plus eight hex digits of the note text, so editing a note makes it a new rule that can be offered again.
