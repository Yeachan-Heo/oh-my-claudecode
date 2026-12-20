# oh-my-claudecode v5.26.0: Bug Fixes and New Features

## Release Notes

Release with **5 new features** and **13 bug fixes** across **20 merged PRs**.

### Highlights

- **advisor-limit: a missing /proc is 'not recognised' (alive), not 'absent'** (#5754)
- **feat(skills): add manual actions-audit skill** (#5756)
- **feat(sandbox): add the sandbox provider SPI types and request checks** (#5759)
- **feat(effect-accept): add the effect acceptance rules parser** (#5762)
- **feat(effect-journal): add the locked effect journal** (#5761)

### New Features

- **advisor-limit: a missing /proc is 'not recognised' (alive), not 'absent'** (#5754)
- **feat(skills): add manual actions-audit skill** (#5756)
- **feat(sandbox): add the sandbox provider SPI types and request checks** (#5759)
- **feat(effect-accept): add the effect acceptance rules parser** (#5762)
- **feat(effect-journal): add the locked effect journal** (#5761)

### Bug Fixes

- **fix(omc-doctor): set NoDefaultCurrentDirectoryInExePath at the top of scripts/omc-doctor.mjs (inline, no import) and make the guard test notice it** (#5745)
- **fix(omc-doctor): substitute ${CLAUDE_SKILL_DIR} in text printed by `guide`** (#5744)
- **fix(shell-parse): give nested() its own here-document queue** (#5741)
- **provider guard: decode short \u and \U ANSI-C escapes** (#5747)
- **provider instructions: bound a symlinked chain file above the task directory to its own directory** (#5748)
- **fix(provider-task): do not lose result_raw to the opportunistic sweep (DRAFT, ask the maintainer about the cleanup default)** (#5732)
- **provider guard: bound the literal pid of the allowed kill form** (#5749)
- **fix(skills): reopen the ralplan and plan review loops after an Architect BLOCK** (#5519)
- **fix(settings-merge): keep secret-named OMC_* keys out of the --template-out file** (#5753)
- **fix(provider-task): harden the Windows executable search before the sweep spawns git** (#5752)
- **fix(hooks): remove the dead context-percent gate at agent spawn** (#5531)
- **git guardrails: read the script after options that follow -c** (#5735)
- **fix(provider): run untracked files through verifyPath in advisor input** (#5746)

### Tests

- **test(hooks): pin the host contract of the jev-compaction hooks module** (#5766)

### Documentation

- **docs(ci): add native fixtures, quality audit and CI wiring** (#5498)

### Stats

**20 PRs merged** | **5 new features** | **13 bug fixes**
