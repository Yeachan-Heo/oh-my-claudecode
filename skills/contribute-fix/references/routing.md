# Routing a defect to its owner

A fix goes to the repository that owns the code with the defect. Name the owner with evidence (a file path, a stack trace, a version check) before drafting anything.

| Where the defect lives | Where the fix goes | Notes |
|---|---|---|
| OMC plugin code or skills (for example `skills/pr/SKILL.md`, `scripts/`, `src/`) | `Yeachan-Heo/oh-my-claudecode`, the `repository` field of `package.json` | Pull request to that repository, from the user's fork |
| Claude Code itself (its CLI, its hooks, its plugin loader) | The public issue tracker of the repository that publishes Claude Code | Issue only; never a pull request here |
| A project's own code | That project's repository, from `git -C <path> remote -v` | Same rules as any pull request |
| OMC or a project seen only through the user's fork | The upstream repository | A fork never receives the pull request; the fork is only the source branch |
| The user's own configuration | No repository | Explain the setting; do not open anything |

## Checks before routing

- A symptom in OMC can come from Claude Code, from the project, or from the user's settings. Show which one the evidence points to, and say what it does not rule out.
- A defect in Claude Code is never fixed in OMC by a workaround presented as a fix. Describe the workaround as a workaround.
- A pull request needs a branch and a verification result. An issue needs reproduction steps.
