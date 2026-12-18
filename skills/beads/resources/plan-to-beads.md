# Plan to Beads

Turn a Claude Code plan file into a beads epic with one task per phase, so the work can be tracked across sessions.

Ported from `integrations/claude-code/commands/plan-to-beads.md` in the beads project (MIT). The conversion is delegated to the `executor` agent instead of `general-purpose`.

## Arguments

An optional path to a plan file. Without it, use the most recent plan:

    ls -t ~/.claude/plans/*.md | head -1

## Steps

1. Read the plan. The title is the first `# Plan:` or `#` heading. The summary is the content under `## Summary`. Each `### Phase N:` or `### N.` section is one phase. List the files the plan changes.
2. Delegate the conversion to the `executor` agent. Give it the plan path and these steps.
3. Create the epic:

       bd create "<plan title>" -t epic -p 1 -d "<summary>. Files: N to modify." --json

4. Create one task per phase. The description is the first paragraph of the phase:

       bd create "<phase title>" -t task -p 2 -d "<description>" --json

5. Make the phases sequential. Each phase depends on the one before it:

       bd dep add <phase N> <phase N-1>

6. Link each task to the epic:

       bd dep add <epic> <task>

7. Reply with a short summary, not raw output. Give the source file, the epic id, each phase with its id and state (ready, or blocked by the previous phase), and the task count. End with `Run bd ready to start.`

## Notes

- The plan file stays where it is.
- Task descriptions use the first paragraph only, which keeps them scannable.
