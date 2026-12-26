/**
 * Git and pull request group: turn commits, the pull request helpers (review, verify, publish, watch and reviewers), the
 * integration branch, and the tools that read GitHub. Each name of the scan is placed once; a few names are settings of
 * features that live in other group files and are named by their id here.
 */

import type { GroupFile } from '../types.js';

const file: GroupFile = {
  features: [
    {
      id: 'auto-commit',
      group: 'git',
      title: "Commit each turn's changes",
      summary: 'Commit the files each turn changed to the current branch when the turn stops.',
      switch: { kind: 'env', env: 'OMC_AUTO_COMMIT', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'git-or-github',
          when: 'on',
          text: 'Creates commits on the current branch and runs the repository git hooks.',
        },
      ],
      surface: 'session',
      needs: [{ kind: 'program', anyOf: ['git'] }],
      docs: 'docs/HOOKS.md',
    },
    {
      id: 'ci-evidence',
      group: 'git',
      title: 'Signed CI evidence for finalize',
      summary: 'Accept a signed CI evidence record for HEAD in omc finalize.',
      switch: { kind: 'env', env: 'OMC_CI_EVIDENCE', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'removes-protection',
          when: 'on',
          text: 'A finalize command whose name matches a job of the signed CI run is not run here; the CI result is its receipt.',
        },
      ],
      surface: 'cli',
      needs: [],
      docs: 'docs/REFERENCE.md#omc-ci-evidence',
    },
    {
      id: 'enable-review-submit',
      group: 'git',
      title: 'Publish reviews from omc review',
      summary: 'Let omc review submit publish a saved review on the pull request.',
      switch: { kind: 'env', env: 'OMC_ENABLE_REVIEW_SUBMIT', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'git-or-github',
          when: 'on',
          text: 'Posts the review on GitHub and can dismiss the reviews it supersedes.',
        },
      ],
      surface: 'cli',
      needs: [{ kind: 'program', anyOf: ['gh'] }],
      docs: 'docs/HOOKS.md',
    },
    {
      id: 'enable-verify-pr',
      group: 'git',
      title: 'Verify a pull request in a container',
      summary: 'Run a pull request check in a container and publish the checked verdict.',
      switch: { kind: 'env', env: 'OMC_ENABLE_VERIFY_PR', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'git-or-github',
          when: 'on',
          text: 'Publishes the verified verdict on the pull request.',
        },
        {
          kind: 'runs-program',
          when: 'on',
          text: 'Starts a Docker or Podman container that runs the pull request code.',
        },
        {
          kind: 'writes-files',
          when: 'on',
          text: 'Keeps the round records and the verification ledger under the OMC state folder.',
        },
      ],
      surface: 'cli',
      needs: [{ kind: 'program', anyOf: ['docker', 'podman'] }],
      docs: 'skills/verify-pr/SKILL.md',
    },
    {
      id: 'integration-branch',
      group: 'git',
      title: 'Integration branch command',
      summary: 'Merge chosen source branches into one integration branch with omc integration-branch.',
      switch: { kind: 'env', env: 'OMC_INTEGRATION_BRANCH', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'git-or-github',
          when: 'on',
          text: 'Merges the source branches into the integration branch of the repository.',
        },
      ],
      surface: 'cli',
      needs: [{ kind: 'program', anyOf: ['git'] }],
      docs: 'docs/REFERENCE.md',
    },
    {
      id: 'pr-authority-gate',
      group: 'safety',
      title: 'Check PRs that change settings',
      summary: 'Refuse gh pr create when the branch widens Claude settings: allow rules, hooks, env or MCP servers.',
      switch: { kind: 'env', env: 'OMC_PR_AUTHORITY_GATE', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'blocks',
          when: 'on',
          text: 'gh pr create is refused while the branch changes an allow rule or a hook in a settings file.',
        },
        {
          kind: 'removes-protection',
          when: 'off',
          text: 'Pull requests that add allow rules or hooks to settings files are not checked.',
        },
      ],
      surface: 'session',
      needs: [],
      docs: 'docs/HOOKS.md',
    },
    {
      id: 'pr-evidence-upload',
      group: 'git',
      title: 'Upload files to a pull request',
      summary: 'Upload screenshots and other files to a pull request through a GitHub web session.',
      switch: { kind: 'env', env: 'OMC_PR_EVIDENCE_UPLOAD', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'sends-data',
          when: 'on',
          text: 'The file is sent to GitHub, where people who can see the pull request can open it.',
        },
        {
          kind: 'git-or-github',
          when: 'on',
          text: 'Changes the pull request on GitHub.',
        },
      ],
      surface: 'cli',
      needs: [{ kind: 'env', anyOf: ['OMC_GH_WEB_COOKIE_FILE'] }],
      docs: 'skills/pr/attachments.md',
    },
    {
      id: 'pr-reviewers',
      group: 'git',
      title: 'Suggest reviewers for a pull request',
      summary: 'Suggest reviewers for a pull request from its history; request --execute asks one of them.',
      switch: { kind: 'env', env: 'OMC_PR_REVIEWERS', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'git-or-github',
          when: 'on',
          text: 'Reads the pull request through gh; request --execute requests one reviewer, and posts a comment that mentions them when GitHub answers 403 or 404.',
        },
      ],
      surface: 'cli',
      needs: [{ kind: 'program', anyOf: ['gh'] }],
      docs: 'skills/pr-reviewers/SKILL.md',
    },
    {
      id: 'pr-watch',
      group: 'git',
      title: 'Wake the session on PR comments',
      summary: 'Watch pull requests and wake the session when a review or comment arrives.',
      switch: { kind: 'env', env: 'OMC_PR_WATCH', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'git-or-github',
          when: 'on',
          text: 'Reads each watched pull request from GitHub on every cycle, once a minute by default.',
        },
        {
          kind: 'writes-files',
          when: 'on',
          text: 'Keeps the watch records and a daemon log under the OMC state directory.',
        },
      ],
      surface: 'both',
      needs: [
        { kind: 'program', anyOf: ['gh'] },
        { kind: 'command', run: 'omc pr-watch daemon start' },
      ],
      docs: 'docs/FEATURES.md#pr-watch-omc-pr-watch-omc_pr_watch',
    },
    {
      id: 'session-pr',
      group: 'git',
      title: 'Bind sessions to pull requests',
      summary: 'Bind a session to a pull request with omc pr, and find sessions by pull request.',
      switch: { kind: 'env', env: 'OMC_SESSION_PR', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'git-or-github',
          when: 'on',
          text: 'omc pr bind asks GitHub for the pull request.',
        },
        {
          kind: 'writes-files',
          when: 'on',
          text: 'Writes the bound pull request to pr.json in the session folder of the project state.',
        },
      ],
      surface: 'cli',
      needs: [{ kind: 'program', anyOf: ['gh'] }],
      docs: 'docs/FEATURES.md#session-pull-request-binding-omc-pr-omc_session_pr',
    },
    {
      id: 'publish',
      group: 'git',
      title: 'Publish a session as a web page',
      summary: 'Publish a session as a static Cloudflare Pages site; --yes makes it public.',
      switch: { kind: 'env', env: 'OMC_PUBLISH', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'sends-data',
          when: 'on',
          text: 'The session is uploaded to Cloudflare, and the page is public once --yes confirms it.',
        },
      ],
      surface: 'cli',
      needs: [
        { kind: 'env', anyOf: ['CLOUDFLARE_ACCOUNT_ID', 'CF_ACCOUNT_ID'] },
        { kind: 'env', anyOf: ['CLOUDFLARE_API_TOKEN', 'CF_API_TOKEN'] },
      ],
      docs: 'docs/REFERENCE.md#publish-a-session-opt-in',
    },
    {
      id: 'review-notify',
      group: 'messages',
      title: 'Notify a reviewer in Lark or Feishu',
      summary: 'Send a Lark or Feishu mention to the reviewer that GitHub has just asked.',
      switch: { kind: 'env', env: 'OMC_REVIEW_NOTIFY', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'sends-data',
          when: 'on',
          text: 'The mention is sent to the Lark or Feishu chat of the team.',
        },
        {
          kind: 'runs-program',
          when: 'on',
          text: 'Runs the before_send command, when review-notify.json sets one, before each message.',
        },
        {
          kind: 'writes-files',
          when: 'on',
          text: 'Writes each decision to review-notify/ledger.jsonl under the OMC state directory.',
        },
      ],
      surface: 'cli',
      needs: [
        { kind: 'program', anyOf: ['gh'] },
        { kind: 'env', anyOf: ['OMC_FEISHU_APP_ID', 'OMC_FEISHU_STEWARD_APP_ID'] },
      ],
      docs: 'docs/NOTIFICATIONS.md',
    },
    {
      id: 'review-rounds',
      group: 'git',
      title: 'Review rounds and their commands',
      summary: 'Review rounds for report_findings: headSha is required, and each finding gets direction and baseline.',
      switch: { kind: 'env', env: 'OMC_REVIEW_ROUNDS', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'writes-files',
          when: 'on',
          text: 'Keeps the round records of each pull request in the OMC state folder.',
        },
      ],
      surface: 'both',
      needs: [],
      docs: 'docs/TOOLS.md',
    },
    {
      id: 'todo-stop-reason-fields',
      group: 'long-running',
      title: 'Normalised stop-reason matching',
      summary: 'Match stop reasons on the normalised fields that the todo continuation reads.',
      switch: { kind: 'env', env: 'OMC_TODO_STOP_REASON_FIELDS', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'removes-protection',
          when: 'on',
          text: 'Auth errors written with hyphens or spaces match too, so the Stop hook lets that stop through for a re-login.',
        },
      ],
      surface: 'session',
      needs: [],
      docs: 'docs/HOOKS.md',
    },
    {
      id: 'trace-events',
      group: 'sessions',
      title: 'Record tool events for replay',
      summary: 'Record every tool call, failed or not, in the session replay, and time every hook run.',
      switch: { kind: 'env', env: 'OMC_TRACE_EVENTS', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'writes-files',
          when: 'on',
          text: 'Writes one event per tool call to the session replay under the OMC state directory, and one row per hook run to hook-timing.jsonl in the Jev log directory (~/.omc/state/jev unless OMC_JEV_LOG_DIR is set).',
        },
      ],
      surface: 'session',
      needs: [],
      docs: 'docs/HOOKS.md',
    },
    {
      id: 'tracker',
      group: 'git',
      title: 'Find duplicate issues',
      summary: 'Check a draft issue against the repository issues for duplicates, read with gh.',
      switch: { kind: 'env', env: 'OMC_TRACKER', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'git-or-github',
          when: 'on',
          text: 'Reads the issues of the repository from GitHub.',
        },
        {
          kind: 'writes-files',
          when: 'on',
          text: 'The calibrate command writes a fit file under .omc/tracker.',
        },
      ],
      surface: 'cli',
      needs: [{ kind: 'program', anyOf: ['gh'] }],
      docs: 'docs/REFERENCE.md#omc-tracker',
    },
    {
      id: 'trust-project-skills',
      group: 'safety',
      title: 'Use skills kept in the project',
      summary: 'Use the skills kept in the project, so a cloned repository can add skills to matching.',
      switch: {
        kind: 'env',
        env: 'OMC_TRUST_PROJECT_SKILLS',
        on: '1',
        off: '0',
        onAlso: ['true'],
        offAlso: ['false', 'off', 'no'],
      },
      whenUnset: { state: 'on' },
      effects: [
        {
          kind: 'removes-protection',
          when: 'on',
          text: 'Skills from a cloned repository can steer the agent.',
        },
      ],
      surface: 'session',
      needs: [],
      docs: 'docs/HOOKS.md',
    },
    {
      id: 'trust-project-tools',
      group: 'teams',
      title: 'Run ACP agents from the project',
      summary: 'Let project ACP agent aliases and project custom tools run; off, they are refused.',
      switch: { kind: 'env', env: 'OMC_TRUST_PROJECT_TOOLS', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'removes-protection',
          when: 'on',
          text: 'A program the repository names runs as an ACP agent, and project custom tool modules load code from the repository.',
        },
      ],
      surface: 'session',
      needs: [],
      docs: 'docs/TOOLS.md',
    },
    {
      id: 'tuner',
      group: 'cost',
      title: 'Offline skill and preference tuners',
      summary: 'Tune learned skills and your saved preferences from past sessions, once a day, with a call limit.',
      switch: {
        kind: 'manual',
        howTo: 'Run `omc tune on`; `omc tune off` stops the scheduled run.',
      },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'costs-money',
          when: 'on',
          text: 'Each tuner call is a model call; OMC_TUNER_DAILY_CALLS limits them per tuner each day.',
        },
        {
          kind: 'sends-data',
          when: 'on',
          text: 'Your messages from past sessions and the text of learned skills go to the model provider.',
        },
        {
          kind: 'runs-program',
          when: 'on',
          text: 'At session start a detached child runs the tuners once a day, when no other session was active for 30 minutes.',
        },
        {
          kind: 'writes-files',
          when: 'on',
          text: 'Rewrites learned skills, keeping a backup of each for `omc tune revert`.',
        },
      ],
      surface: 'both',
      needs: [{ kind: 'program', anyOf: ['claude'] }],
      docs: 'skills/tune/SKILL.md',
    },
    {
      id: 'video-provider',
      group: 'models',
      title: 'Video generation provider',
      summary: 'Use the Letta cloud provider for the video_generate tool; each job is paid and sends the prompt.',
      switch: {
        kind: 'manual',
        env: 'OMC_VIDEO_PROVIDER',
        howTo: 'Set OMC_VIDEO_PROVIDER=letta and the Letta credentials.',
      },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'costs-money',
          when: 'on',
          text: 'Each video job is a paid Letta job.',
        },
        {
          kind: 'sends-data',
          when: 'on',
          text: 'The prompt and the job parameters are sent to Letta Cloud.',
        },
      ],
      surface: 'session',
      needs: [
        { kind: 'env', anyOf: ['LETTA_BASE_URL'] },
        { kind: 'env', anyOf: ['LETTA_API_KEY'] },
      ],
      docs: 'docs/TOOLS.md',
    },
    {
      id: 'watch',
      group: 'git',
      title: 'Send AI comments to a session',
      summary: 'Send AI!, AI? and AI comments from changed lines to a tmux pane or a channel session.',
      switch: { kind: 'env', env: 'OMC_WATCH', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'writes-files',
          when: 'on',
          text: 'Keeps a record of the comments already sent, under the OMC state folder.',
        },
      ],
      surface: 'cli',
      needs: [
        { kind: 'program', anyOf: ['tmux'] },
        { kind: 'command', run: 'omc watch comments --pane <pane id>' },
      ],
      docs: 'docs/REFERENCE.md',
    },
    {
      id: 'tools-http',
      group: 'safety',
      title: 'Tools over HTTP with a token',
      summary: 'Serve the agent tools over HTTP to clients that hold the bearer token.',
      switch: {
        kind: 'manual',
        howTo: 'Set OMC_TOOLS_HTTP_TOKEN (at least 24 characters) and start the tools HTTP server.',
      },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'runs-program',
          when: 'on',
          text: '`omc tools serve` listens on 127.0.0.1 and answers the tool calls that carry the token.',
        },
        {
          kind: 'removes-protection',
          when: 'on',
          text: 'A tool named in OMC_TOOLS_HTTP_ALLOW, or a read-only one outside the opt-in groups, runs for any caller with the token.',
        },
      ],
      surface: 'cli',
      needs: [{ kind: 'env', anyOf: ['OMC_TOOLS_HTTP_TOKEN'] }],
      docs: 'docs/TOOLS.md',
    },
  ],
  settings: [
    {
      kind: 'option',
      name: 'OMC_AUTO_COMMIT_DIRTY',
      feature: 'auto-commit',
      title: 'Save uncommitted changes first',
      summary: "Commit your own uncommitted changes in a separate commit before the agent's first write of a turn.",
      switch: { kind: 'env', env: 'OMC_AUTO_COMMIT_DIRTY', on: 'on', off: 'off' },
      whenUnset: { state: 'on' },
      effects: [
        {
          kind: 'git-or-github',
          when: 'on',
          text: 'Saves your uncommitted tracked files in a commit of their own before the agent first writes in a turn.',
        },
        {
          kind: 'git-or-github',
          when: 'off',
          text: 'Changes you had before a turn can then end up in the turn commit.',
        },
      ],
    },
    {
      kind: 'option',
      name: 'OMC_PR_REVIEWERS_DEEP_HISTORY',
      feature: 'pr-reviewers',
      title: 'Deeper domain history',
      summary: 'Count up to 50 domain commits per author for reviewer suggestions, instead of 10.',
      switch: { kind: 'env', env: 'OMC_PR_REVIEWERS_DEEP_HISTORY', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [],
    },
    {
      kind: 'value',
      name: 'OMC_PR_WATCH_CYCLE_MS',
      feature: 'pr-watch',
    },
    {
      kind: 'value',
      name: 'OMC_PR_WATCH_LIMIT',
      feature: 'pr-watch',
    },
    {
      kind: 'value',
      name: 'OMC_PR_WATCH_WAKE_MAX_MS',
      feature: 'pr-watch',
    },
    {
      kind: 'option',
      name: 'OMC_PUBLISH_CREATE_PROJECT',
      feature: 'publish',
      title: 'Create the Pages project',
      summary: 'Create the Cloudflare Pages project when it does not exist yet.',
      switch: { kind: 'env', env: 'OMC_PUBLISH_CREATE_PROJECT', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'sends-data',
          when: 'on',
          text: 'Creates a project on your Cloudflare account when the name is missing.',
        },
      ],
    },
    {
      kind: 'value',
      name: 'OMC_TOOLS_HTTP_ALLOW',
      feature: 'tools-http',
    },
    {
      kind: 'value',
      name: 'OMC_TOOLS_HTTP_TOKEN',
      feature: 'tools-http',
    },
    {
      kind: 'value',
      name: 'OMC_TRUSTED_CLI_DIRS',
      feature: 'team-custom-providers',
    },
    {
      kind: 'value',
      name: 'OMC_TUNER_DAILY_CALLS',
      feature: 'tuner',
    },
    {
      kind: 'value',
      name: 'OMC_USER_TIMEZONE',
      feature: 'time-envelope',
    },
    {
      kind: 'value',
      name: 'OMC_WEIXIN_TOKEN',
      feature: 'notify',
    },
  ],
  internal: [
    {
      name: 'OMC_UPDATE_PLUGIN_CACHE_SYNCED',
      reason: 'Set by the auto-update run for its own child process to say the plugin cache is synced; the user does not set it.',
    },
  ],
};

export default file;
