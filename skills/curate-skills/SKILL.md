---
name: curate-skills
description: "Manual review of learned skills: proposes merges and patches for overlapping or stale skills, applies them only after the user agrees, backs up first and archives instead of deleting."
disable-model-invocation: true
---

# Curate Skills

Use this skill only when the user asks to review, merge or clean up learned skills. It is invoked by hand; it does not run in the background and it does not use a helper model.

## Rules

- Never delete a file. Old skills go to the archive with `omc skill-curator archive <name>`.
- Make no change before the user agrees to a specific proposal.
- Back up before the first change with `omc skill-curator backup`.
- Work in the foreground in this session.

## Procedure

1. Run `omc skill-curator status --json` and read the rows. Pinned and locked skills are not changed; say which ones you left alone. The idle clock runs only when `OMC_SKILL_CURATOR=1` is set in the environment that runs `omc`. Without it every row shows idle 0: report that stale detection is unavailable and do not conclude that nothing is stale.
2. Find overlaps: skills with the same triggers or the same problem. Find stale ones: rows whose `decision` is `stale` or `archive`.
3. Write the proposal as a numbered list. For each item give the skill names, the action (merge into a named skill, patch a named skill, or archive it), and the reason from the status row. Ask for consent, then stop.
4. After consent, run `omc skill-curator backup`, then apply only the agreed items. For a merge, write the merged content into the surviving skill file, then archive the old files with `omc skill-curator archive <name>`. A learned skill is also exposed to Claude Code at `<CLAUDE_CONFIG_DIR or ~/.claude>/skills/<name>/SKILL.md`: a symlink follows the edit, but when it is a regular file with the same bytes as the survivor before the edit (the copy fallback on systems without symlink permission), write the merged content there too. Archiving the losing skill removes its own compatibility entry, so the merged survivor is then the only native copy.
5. Report every archive path. Each archived skill comes back with `omc skill-curator restore <name>`.

## Limits

- Project skills (`.omc/skills`, `.agents/skills`) are reported only.
- Plugin skills are not learned skills; leave them alone.
- Run `restore` only when the user asks for it.
- Idle time counts only the injections that OMC hooks recorded while `OMC_SKILL_CURATOR=1`. Native Claude Code use of a skill through its compat entry is not counted.
- After a gap in observation (the switch was off, or no session started with it on for 7 days), `status` and `run` treat every skill as idle 0 days until the next session start with the switch on.
