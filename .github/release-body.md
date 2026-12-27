# oh-my-claudecode v5.30.0: treat Russian questions, register native skills, observe unresolved threads

## Release Notes

Release with **15 new features**, **1 security improvement**, **22 bug fixes**, **7 other changes** across **61 merged PRs**.

### Highlights

- **feat(keyword-detector): treat Russian questions about a mode as informational** (#5234)
- **feat(agents): register native skills in the canonical registry** (#5492)
- **feat(watch-pr): observe unresolved threads and stack priority** (#5493)
- **feat(ledger): add verification receipts and assessment** (#5494)
- **feat(installer): fuse the native installer and package entry** (#5496)
- **fix(security): lowercase /computemetadata in SSRF DANGEROUS_PATHS** (#6238)

### New Features

- **feat(keyword-detector): treat Russian questions about a mode as informational** (#5234)
- **feat(agents): register native skills in the canonical registry** (#5492)
- **feat(watch-pr): observe unresolved threads and stack priority** (#5493)
- **feat(ledger): add verification receipts and assessment** (#5494)
- **feat(skills): fuse the pstack playbook catalog and capability contract** (#5487)
- **feat(session): scope session history to the active workspace** (#5495)
- **feat(installer): fuse the native installer and package entry** (#5496)
- **perf(worktree-paths): skip git probes that no .git entry can answer** (#5510)
- **feat(hooks): budget Bash output by context pressure and deliver Stop context as deltas** (#5974)
- **feat(memory): add memory utility scoring and an external memory provider** (#5980)
- **feat(memory): portable memory bundles with snapshots, imports and folder sync** (#5997)
- **feat(session): bind pull requests to sessions by hand behind OMC_SESSION_PR** (#6020)
- **feat(hooks): keep the last turn as a per-branch note and offer it at start** (#6220)
- **feat(session-search): answer past-session questions in a forked context** (#6222)
- **feat(budget): run cost limit with bundled prices, graph mode and unpriced models** (#6223)

### Security & Hardening

- **fix(security): lowercase /computemetadata in SSRF DANGEROUS_PATHS** (#6238)

### Bug Fixes

- **fix(hooks): run git-guardrails for the PowerShell tool as well** (#5232)
- **fix(ralph): read a reviewer's report that arrives as a hand-back** (#5508)
- **fix(omc-doctor): pin source and require diff confirmation for CLAUDE.md** (#5530)
- **fix(directory-context): do not inject AGENTS.md/README.md from outside cwd** (#5551)
- **fix(hud): add modelBrackets option to disable model brackets** (#6121)
- **fix(notepad): write $ sequences in priority notes literally in the template hook** (#6127)
- **fix(wiki): check the file sources of a page when it is read** (#6219)
- **fix: address Codex review findings from #6229** (#6230)
- **fix(bridge): make standalone v5.29.2 bundles start and catch divergence in CI** (#6231)
- **fix(release): keep the checkout clean and accept the omc-acp bin** (#6235)
- **fix(hooks): skip pressure storage while the secret store is unreadable** (#6236)
- **fix(deck): mask stored value whitespace in the written question** (#6237)
- **fix(mcp): merge non-adjacent Codex mcp_servers .env and .headers subtables** (#6239)
- **fix: hang up failed calls, separate mail replies and bound auto-memory sources** (#6243)
- **fix: keep local edits on prune, mail replies after a restart, and closed connections closed** (#6244)
- **fix: make Teams transcripts, WhatsApp pairing and phone calls work with the real services** (#6245)
- **fix: keep phone calls connected, watch reopened PRs and survive session-file errors** (#6246)
- **fix(team): start detached teams on tmux servers without a current target** (#6044)
- **fix(hooks): apply the ralplan gate for ralph: in the standalone hook template** (#5604)
- **fix(acp): quote Windows adapter command lines for cmd.exe** (#6117)
- **fix: keep unsaved log rows in memory backups and time out stalled channel sends** (#6247)
- **fix(voice): deduplicate redelivered Gather webhooks** (#6248)

### Documentation

- **docs(team): drop claims about behavior that no longer exists** (#5554)
- **docs(skills): note ralplan gate applies only on the TypeScript bridge path** (#5600)
- **docs: link the MarginLab Claude Code tracker without a live badge** (#5601)
- **docs(plan): note ralplan stop-hook state applies to the TypeScript hook path** (#5602)
- **docs(deep-interview): note ralplan gate scope by hook path** (#5603)
- **docs(jev): say the local ONNX models are not validated for the shipped points** (#6129)

### Other Changes

- **chore(team): remove wrappers that live paths replaced** (#5552)
- **chore(team): remove team helpers nothing calls** (#5553)
- **test(hooks): retry parity sandbox cleanup on ENOTEMPTY** (#5597)
- **Keep session data and settings across a preserve-mode relaunch** (#6153)
- **Refuse more destructive git forms and read shell-fed text as commands** (#6154)
- **Wake OpenClaw from the script hooks** (#6157)
- **Add omc sandbox merge to apply a sandbox's change to the main tree** (#6224)

### Stats

- **61 PRs merged** | **15 new features** | **22 bug fixes** | **1 security/hardening improvement** | **7 other changes**

### Install / Update

The npm CLI and the Claude Code marketplace/plugin are separate install tracks, not either/or replacements. Update whichever track you use; if you have both installed, update both. CLI-dependent skill paths such as `ask` and CLI-backed `team` require the `omc` CLI from the npm package.

**CLI / runtime:**

```bash
npm install -g oh-my-claude-sisyphus@5.30.0
```

**Claude Code plugin:**

```text
/plugin marketplace update omc
```

**Full Changelog**: https://github.com/Yeachan-Heo/oh-my-claudecode/compare/v5.29.2...v5.30.0

## Contributors

Thank you to all contributors who made this release possible!

@agerescue @Alexyodude @iyoda @maciejdrazkowski @pangpang778 @seunggabi @willowite @Yeachan-Heo @zhengqiuyang
