# oh-my-claudecode v5.21.0: notice to send, add co-change, blue-green-deploy, add a local

## Release Notes

Release with **7 new features**, **4 bug fixes** across **12 merged PRs**.

### Highlights

- **feat(task-list): notice to send the plan to task_list on the first multi-step prompt, behind OMC_TASK_LIST_EAGER** (#5653)
- **feat(skills): add co-change, blue-green-deploy and pr-program manual skills and a Feishu reply channel** (#5693)
- **feat(jev): add a local Jev server on loopback for an OpenAI-compatible engine** (#5684)
- **feat(tools): add opt-in artifact publishing tool group** (#5681)
- **feat(provider): account pins, role-based subagent accounts and a fallback profile** (#5696)

### New Features

- **feat(task-list): notice to send the plan to task_list on the first multi-step prompt, behind OMC_TASK_LIST_EAGER** (#5653)
- **feat(skills): add co-change, blue-green-deploy and pr-program manual skills and a Feishu reply channel** (#5693)
- **feat(jev): add a local Jev server on loopback for an OpenAI-compatible engine** (#5684)
- **feat(tools): add opt-in artifact publishing tool group** (#5681)
- **feat(provider): account pins, role-based subagent accounts and a fallback profile** (#5696)
- **feat(plan): attest approved plan versions and warn when they change** (#5680)
- **feat(hooks): Bash intercept rules behind OMC_BASH_INTERCEPT** (#5620)

### Bug Fixes

- **fix(jev): quoted header names in series mask, bounded sent input** (#5703)
- **fix(provider): keep the rescue error line out of the consultation command** (#5699)
- **fix(uninstall): keep helpers and hook files that surviving registrations use** (#5676)
- **fix(run): keep synchronous-git Stop hooks on the killable child path** (#5677)

### Stats

- **12 PRs merged** | **7 new features** | **4 bug fixes** | **0 security/hardening improvements** | **0 other changes**

### Install / Update

The npm CLI and the Claude Code marketplace/plugin are separate install tracks, not either/or replacements. Update whichever track you use; if you have both installed, update both. CLI-dependent skill paths such as `ask` and CLI-backed `team` require the `omc` CLI from the npm package.

**CLI / runtime:**

```bash
npm install -g oh-my-claude-sisyphus@5.21.0
```

**Claude Code plugin:**

```text
/plugin marketplace update omc
```

**Full Changelog**: https://github.com/Yeachan-Heo/oh-my-claudecode/compare/v5.20.0...v5.21.0

## Contributors

Thank you to all contributors who made this release possible!

@maciejdrazkowski @Yeachan-Heo
