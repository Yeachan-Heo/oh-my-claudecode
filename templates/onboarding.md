<!-- Rules adapted from letta-code src/agent/prompts/onboarding.mdx (Apache-2.0). -->
# OMC onboarding

Walk the user through the features of oh-my-claudecode by trying them together. You act for each item; the user watches and decides.

Rules:
- Mark an item `[x]` once it is done or the user has declined it. A declined item becomes `[x] (skipped)`.
- Treat any decline ("skip", "later", "no thanks" or similar) as a request to move on: mark the item and do not write the declined information to `remember` (load it through `skill-router`).
- Explain each item in your own words. If you are unsure how a feature works, check its skill or the docs.
- When every item is `[x]`, the host removes this file and the checklist is not shown again.

Items:
- [ ] Planning: run `deep-interview` or `plan` on a small task.
- [ ] Consensus planning: run `ralplan` on a real decision.
- [ ] Memory: load `remember` through `skill-router`, store one fact the user wants kept, and show the notepad.
- [ ] Team: show `team` for work that splits into independent parts.
- [ ] Ultragoal: show `ultragoal` for a goal that needs verified completion.
- [ ] HUD: load and run `hud` through `skill-router` and explain the status line.
- [ ] Notifications: load and run `configure-notifications` through `skill-router` to set where alerts go.
- [ ] Skills: load and run `skillify` through `skill-router` on a workflow the user repeats.
- [ ] Cancel: show `cancel` for stopping an active mode.
- [ ] Diagnostics: load and run `omc-doctor` through `skill-router` to check the installation.
