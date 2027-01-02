/**
 * Feature panel entries of the group "Teams and agents": agents, delegation, teams, subagents and the switches that
 * the team runtime reads. A setting that belongs to a feature of another group names that feature by its id.
 */

import type { FeatureEntry, GroupFile, SettingEntry } from '../types.js';
import { retiredReason } from '../retired-reason.js';

const ROLE_FIELDS: Readonly<Record<string, readonly string[]>> = {
  analyst: ['account', 'agent', 'model', 'provider', 'reasoningEffort'],
  architect: ['account', 'agent', 'model', 'provider', 'reasoningEffort'],
  'code-reviewer': ['account', 'agent', 'model', 'provider', 'reasoningEffort'],
  'code-simplifier': ['account', 'agent', 'model', 'provider', 'reasoningEffort'],
  critic: ['account', 'agent', 'model', 'provider', 'reasoningEffort'],
  debugger: ['account', 'agent', 'model', 'provider', 'reasoningEffort'],
  designer: ['account', 'agent', 'model', 'provider', 'reasoningEffort'],
  'document-specialist': ['account', 'agent', 'model', 'provider', 'reasoningEffort'],
  executor: ['account', 'agent', 'model', 'provider', 'reasoningEffort'],
  explore: ['account', 'agent', 'model', 'provider', 'reasoningEffort'],
  orchestrator: ['model'],
  planner: ['account', 'agent', 'model', 'provider', 'reasoningEffort'],
  'security-reviewer': ['account', 'agent', 'model', 'provider', 'reasoningEffort'],
  'test-engineer': ['account', 'agent', 'model', 'provider', 'reasoningEffort'],
  writer: ['account', 'agent', 'model', 'provider', 'reasoningEffort'],
};

const PROVIDERS = ['antigravity', 'blackbox', 'claude', 'codex', 'cursor', 'gemini', 'grok', 'opencode', 'openhands'] as const;

/** A key of omc-jsonc that the team reads: one value per key, owned by a feature. */
const configValue = (path: string, feature: string): SettingEntry => ({ kind: 'value', name: `omc-jsonc:${path}`, feature });

const roleRouting: SettingEntry[] = Object.entries(ROLE_FIELDS).flatMap(([role, fields]) =>
  fields.map((field) => configValue(`team.roleRouting.${role}.${field}`, 'team-routing')),
);
const providerBilling: SettingEntry[] = PROVIDERS.map((p) => configValue(`team.providerBilling.${p}`, 'team-routing'));
const providerMinVersions: SettingEntry[] = PROVIDERS.map((p) => configValue(`team.providerMinVersions.${p}`, 'team-routing'));

const features: FeatureEntry[] = [
  {
    id: 'worker-lean-start',
    group: 'teams',
    title: 'Lighter start for team workers',
    summary: 'Claude workers of omc team start without the notices, auto memory and code map meant for you. Plugin only.',
    switch: { kind: 'env', env: 'OMC_WORKER_LEAN_START', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'less-context',
        when: 'on',
        text: 'With OMC_TEAM_WORKER set, SessionStart skips the wiki index, auto memory, observation index, version drift, update and HUD checks, ralph restore, pending tasks, wishes, the what\'s-new notice and the startup codebase map. Project memory, notepad and guards stay.',
      },
    ],
    surface: 'session',
    needs: [],
    docs: 'docs/HOOKS.md',
  },
  {
    id: 'board',
    group: 'teams',
    title: 'Task list that Claude works through',
    summary: 'Adds omc board: a task list that Claude sessions work through one by one within a budget you set.',
    switch: { kind: 'env', env: 'OMC_BOARD', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Keeps the board tasks and their claim locks under the project state folder, in state/board.',
      },
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Copies the ralph skill to .claude/skills/ralph when it is missing.',
      },
      {
        kind: 'runs-program',
        when: 'on',
        text: 'omc board run starts one headless claude session per task, then runs each verify command with your rights, without a sandbox.',
      },
      {
        kind: 'costs-money',
        when: 'on',
        text: 'Each session is billed by Claude, up to the USD budget of the run.',
      },
      {
        kind: 'sends-data',
        when: 'on',
        text: 'The task text and the project files a session reads are sent to Claude.',
      },
      {
        kind: 'removes-protection',
        when: 'on',
        text: 'Session edits in the project are accepted without a prompt (acceptEdits); Bash follows the project and local rules.',
      },
    ],
    surface: 'cli',
    needs: [{ kind: 'program', anyOf: ['claude'] }],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'a2a',
    group: 'teams',
    title: 'Work with agents elsewhere (A2A)',
    summary: 'Add agents that run elsewhere and send them tasks. A2A is a common protocol between agents.',
    switch: { kind: 'env', env: 'OMC_A2A', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'sends-data',
        when: 'on',
        text: 'Messages sent with a2a_send leave this machine for the agent or peer you choose.',
      },
      {
        kind: 'costs-money',
        when: 'on',
        text: 'omc a2a serve runs one claude -p for each message of an accepted peer (OMC_A2A_PEERS=1), billed to your Claude usage.',
      },
      {
        kind: 'sends-data',
        when: 'on',
        text: 'omc a2a serve runs claude with Read, Grep and Glob in the folder it was started in, and sends the reply to the peer; with OMC_A2A_GUARD off, nothing checks the reply.',
      },
    ],
    surface: 'both',
    needs: [{ kind: 'listed', env: 'OMC_ENABLE_TOOLS', item: 'a2a' }],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'acp',
    group: 'teams',
    title: 'Run other coding agents',
    summary: 'Hand a task to Codex, Gemini, OpenCode or another coding agent. Its provider bills you for the run.',
    switch: { kind: 'env', env: 'OMC_ACP', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'runs-program',
        when: 'on',
        text: 'acp_run and omc acp run start the coding agent program you name, which runs with its own permissions.',
      },
      {
        kind: 'sends-data',
        when: 'on',
        text: 'The task text goes to the agent you name, which calls its own provider.',
      },
      {
        kind: 'costs-money',
        when: 'on',
        text: 'Each run is billed by the provider of the agent you name.',
      },
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Each run writes its session/update events to .omc/state/acp/<id>.jsonl.',
      },
    ],
    surface: 'both',
    needs: [{ kind: 'listed', env: 'OMC_ENABLE_TOOLS', item: 'acp' }],
    docs: 'docs/ACP.md',
  },
  {
    id: 'agent-result',
    group: 'teams',
    title: 'Keep full agent results',
    summary: 'Save the full final report of each agent, so Claude can open it again later.',
    switch: { kind: 'env', env: 'OMC_AGENT_RESULT', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Full agent results are written to the OMC state directory, and deleted after the retention period at session end.',
      },
    ],
    surface: 'session',
    needs: [],
    docs: 'docs/HOOKS.md',
  },
  {
    id: 'agent-yield',
    group: 'teams',
    title: 'Structured agent results',
    summary: 'Let an agent return its result as data with agreed fields, which Claude gets next to the report.',
    switch: { kind: 'env', env: 'OMC_AGENT_YIELD', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'less-context',
        when: 'on',
        text: 'When a foreground Agent call returns, its structured result is added to the caller context, cut to 4 KB if longer. A background agent\'s result is not added.',
      },
      {
        kind: 'blocks',
        when: 'on',
        text: 'With OMC_SUBAGENT_STOP_GATE=1, a subagent that declared a structured result and has not submitted it is held back from stopping.',
      },
    ],
    surface: 'session',
    needs: [],
    docs: 'docs/HOOKS.md',
  },
  {
    id: 'delegate',
    group: 'teams',
    title: 'Limits for an agent\'s own account',
    summary: 'Decide whether an agent with its own mail or calendar account may only read and draft, or also send.',
    switch: { kind: 'env', env: 'OMC_DELEGATE', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'blocks',
        when: 'on',
        text: 'A send call is refused at level 1, a hard-blocked tool is refused at every level, and a write to .omc/delegate.jsonc is refused. An invalid .omc/delegate.jsonc makes every tool call refused until it is fixed.',
      },
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Each send, draft, admin and hard-block call adds a row to delegate/audit.jsonl in the state directory, with a hash of its input, not the input (unless audit is false).',
      },
    ],
    surface: 'session',
    needs: [{ kind: 'command', run: 'omc delegate init' }],
    docs: 'docs/DELEGATION-ENFORCER.md',
  },
  {
    id: 'fleet',
    group: 'teams',
    title: 'Hand stuck pull requests to a person',
    summary: 'Count Claude\'s attempts to fix a pull request and label it for a person when they keep failing.',
    switch: { kind: 'env', env: 'OMC_FLEET', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'git-or-github',
        when: 'on',
        text: 'Reads PRs with gh and labels them omc:takeover or omc:needs-human; a stuck PR gets a comment, and fleet sweep later removes omc:takeover with a second one.',
      },
    ],
    surface: 'cli',
    needs: [{ kind: 'program', anyOf: ['gh'] }],
    docs: 'docs/FEATURES.md',
  },
  {
    id: 'council',
    group: 'teams',
    title: 'Council of AI models',
    summary: 'Let Codex, Gemini and Claude answer one question, criticize each other and sum up. Every call is paid.',
    switch: { kind: 'env', env: 'OMC_COUNCIL', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'costs-money',
        when: 'on',
        text: 'Each seat is a call to an external provider, billed by that provider.',
      },
      {
        kind: 'sends-data',
        when: 'on',
        text: 'The task and the context files are sent to every provider in the roster.',
      },
      {
        kind: 'runs-program',
        when: 'on',
        text: 'Each seat starts the CLI of its provider (codex, gemini or claude) as a child process.',
      },
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Each run keeps its request and summary in state/council/<runId>/ under the OMC state directory.',
      },
    ],
    surface: 'cli',
    needs: [{ kind: 'program', anyOf: ['codex', 'gemini', 'claude'] }],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'moa',
    group: 'teams',
    title: 'One answer from several models',
    summary: 'Ask several models for advice first, then let one model write the answer.',
    switch: { kind: 'env', env: 'OMC_MOA', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'costs-money',
        when: 'on',
        text: 'Each request is billed by the provider of every model it calls.',
      },
      {
        kind: 'sends-data',
        when: 'on',
        text: 'Each reference model receives the user and assistant text, with tool calls and tool results cut to 2000 characters each.',
      },
    ],
    surface: 'both',
    needs: [
      { kind: 'feature', anyOf: ['provider-proxy'] },
      { kind: 'command', run: 'omc moa list' },
    ],
    docs: 'docs/PROVIDER-WORKERS.md',
  },
  {
    id: 'batch',
    group: 'teams',
    title: 'Background batch tasks',
    summary: 'Send many files to a paid batch service in one go and save each answer as a new file in the project.',
    switch: { kind: 'env', env: 'OMC_BATCH', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'costs-money',
        when: 'on',
        text: 'Batch tasks are billed by the provider, up to the cost bound of each plan. Needs batch.wireApi in the provider profile or OMC_BATCH_PROVIDER.',
      },
      {
        kind: 'sends-data',
        when: 'on',
        text: 'Each source file is sent to the batch provider as the user message.',
      },
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Every batch task and its state are kept in the batch ledger under the OMC state directory.',
      },
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Answers are written to the target files in your project; an existing file is never overwritten.',
      },
    ],
    surface: 'both',
    needs: [
      { kind: 'env', anyOf: ['OMC_BATCH_INPUT_PRICE_PER_1M_USD'] },
      { kind: 'env', anyOf: ['OMC_BATCH_OUTPUT_PRICE_PER_1M_USD'] },
    ],
    docs: 'docs/PROVIDER-WORKERS.md',
  },
  {
    id: 'team-report',
    group: 'teams',
    title: 'Team activity reports',
    summary: 'Count who committed and who opened pull requests and issues on GitHub in a day, week or month.',
    switch: { kind: 'env', env: 'OMC_TEAM_REPORT', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'git-or-github',
        when: 'on',
        text: 'Reads pull requests, issues and commits of the repositories you name with the gh command.',
      },
      {
        kind: 'sends-data',
        when: 'on',
        text: 'The bot token is sent to Discord to read the channel you name; nothing is posted there.',
      },
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Reports are stored in a database under ~/.omc/team-reports; schedule also writes a script under .omc/cron-scripts in the project.',
      },
      {
        kind: 'runs-program',
        when: 'on',
        text: 'omc team-report schedule adds a cron job that runs the report on the host scheduler.',
      },
    ],
    surface: 'cli',
    needs: [{ kind: 'program', anyOf: ['gh'] }],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'team-pr-flow',
    group: 'teams',
    title: 'Workers open pull requests',
    summary: 'Each worker of omc team hands in its work as a pull request. You review and merge it yourself.',
    switch: { kind: 'env', env: 'OMC_TEAM_PR_FLOW', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'blocks',
        when: 'on',
        text: 'A worker can push only its own branch, and Claude workers cannot merge a pull request with gh. A task that changed files is not accepted as done without a PR: line with the link. This guards against mistakes: workers other than Claude can get past the push check with git push --no-verify.',
      },
      {
        kind: 'git-or-github',
        when: 'on',
        text: 'Each worker is asked to push its branch omc-team/<team>/<worker> to origin and open a pull request with gh.',
      },
    ],
    surface: 'both',
    needs: [
      { kind: 'program', anyOf: ['git'] },
      { kind: 'program', anyOf: ['gh'] },
    ],
    docs: 'docs/TEAM-WORKTREE-MODE.md',
  },
  {
    id: 'team-phase-guard',
    group: 'teams',
    title: 'Keep team steps in order',
    summary: 'The team skill cannot begin its final check with open tasks or go on fixing without end.',
    switch: { kind: 'env', env: 'OMC_TEAM_PHASE_GUARD', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'blocks',
        when: 'on',
        text: 'A move into team-verify with tasks still open is refused. A team-fix entry past max_fix_loops (default 3) marks the run failed.',
      },
    ],
    surface: 'session',
    needs: [],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'team-read-guard',
    group: 'teams',
    title: 'Read-only team roles',
    summary: 'Claude workers in reading roles, such as critic, cannot edit your files or run commands that change them.',
    switch: {
      kind: 'manual',
      howTo: 'Set OMC_TEAM_WORKER_PERMISSIONS to guarded or probe in your shell or in settings.json before omc team starts. The launcher then sets OMC_TEAM_READ_GUARD=1 for Claude read-only workers.',
    },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'blocks',
        when: 'on',
        text: 'Shell and edit calls of a Claude read-only worker outside its profile are refused. Codex and other CLIs are not covered.',
      },
    ],
    surface: 'both',
    needs: [],
    docs: 'docs/PROVIDER-WORKERS.md',
  },
  {
    id: 'team-track-record',
    group: 'teams',
    title: 'Count finished and failed team tasks',
    summary: 'Count how many tasks each AI program finished or failed in each role, for example Codex as critic.',
    switch: { kind: 'env', env: 'OMC_TEAM_TRACK_RECORD', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Each finished team task adds its outcome to a track-record file in the OMC state directory.',
      },
    ],
    surface: 'cli',
    needs: [],
    docs: 'docs/PROVIDER-WORKERS.md',
  },
  {
    id: 'team-history',
    group: 'teams',
    title: 'Keep a record of closed teams',
    summary: 'Keep a record of each closed omc team, so that omc team list and show can still explain it.',
    switch: { kind: 'env', env: 'OMC_TEAM_HISTORY', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Each closed team adds one record to the .omc/state/team-history folder of the project. Task descriptions and messages are not stored.',
      },
    ],
    surface: 'cli',
    needs: [],
    docs: 'docs/REFERENCE.md#team-history',
  },
  {
    id: 'team-mail-reminders',
    group: 'teams',
    title: 'Remind Claude of team mail',
    summary: 'At session start, show team work that waits, and hold one Stop per open worker question.',
    switch: { kind: 'env', env: 'OMC_TEAM_MAIL_REMINDERS', on: '1', off: '0' },
    whenUnset: { state: 'on' },
    effects: [
      {
        kind: 'blocks',
        when: 'on',
        text: 'A stop is held once for each worker question the leader has not answered.',
      },
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Remembers which finished results it has shown, and the questions already shown.',
      },
    ],
    surface: 'session',
    needs: [],
    docs: 'docs/HOOKS.md',
  },
  {
    id: 'team-custom-providers',
    group: 'teams',
    title: 'Use other AI programs in teams',
    summary: 'Let omc team start an AI program that OMC does not know and that you describe in your config file.',
    switch: { kind: 'env', env: 'OMC_TEAM_CUSTOM_PROVIDERS', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'runs-program',
        when: 'on',
        text: 'Team workers run the executables and arguments that you define in team.customProviders.',
      },
    ],
    surface: 'cli',
    needs: [{ kind: 'config', file: 'omc-jsonc', path: 'team.customProviders' }],
    docs: 'docs/REFERENCE.md#team-custom-providers',
  },
  {
    id: 'team-provider-hooks',
    group: 'teams',
    title: 'Status hooks for team workers',
    summary: 'Adds OMC status hooks to Codex or Cursor, so omc team reads the state of those workers exactly.',
    switch: {
      kind: 'manual',
      howTo:
        'Run omc team hooks install codex (or cursor) in a terminal and answer y. omc team hooks remove codex (or cursor) undoes it. Nothing is installed by default.',
    },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Adds OMC entries to hooks.json in the Codex or Cursor home and keeps a copy of the hook script in the OMC state folder.',
      },
      {
        kind: 'removes-protection',
        when: 'on',
        text: 'Codex marks the added hooks as trusted, so they run without its review prompt.',
      },
      {
        kind: 'runs-program',
        when: 'on',
        text: 'Every Codex and Cursor session runs the hook command; the script itself starts only for omc team workers.',
      },
    ],
    surface: 'cli',
    needs: [{ kind: 'program', anyOf: ['codex', 'cursor-agent'] }],
    docs: 'docs/REFERENCE.md#omc-team-hooks',
  },
  {
    id: 'teams-auto-merge',
    group: 'teams',
    title: 'Merge worker changes automatically',
    summary: 'While a team runs, OMC merges the changes of every worker into your current branch.',
    switch: { kind: 'env', env: 'OMC_TEAMS_AUTO_MERGE', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'git-or-github',
        when: 'on',
        text: 'Every worker\'s edits are committed with git add -A (Claude after a Write or Edit call, other CLIs by a file watcher) and merged into your current branch while the team runs; the other workers are rebased. main and master are refused.',
      },
    ],
    surface: 'cli',
    needs: [{ kind: 'program', anyOf: ['git'] }],
    docs: 'docs/TEAM-WORKTREE-MODE.md',
  },
  {
    id: 'team-stack-base',
    group: 'teams',
    title: 'Start a task from another task\'s work',
    summary: 'A task can name an earlier task, and its worker then starts from that finished work.',
    switch: { kind: 'env', env: 'OMC_TEAM_STACK_BASE', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'git-or-github',
        when: 'on',
        text: 'A worker whose task names base_task_id fast-forwards its worktree to that task commit (--ff-only) before it starts. Needs OMC_TEAM_STACK_BASE, named worktrees, and base_task_id listed in depends_on.',
      },
    ],
    surface: 'cli',
    needs: [{ kind: 'program', anyOf: ['git'] }],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'file-locks',
    group: 'teams',
    title: 'Warn when two agents edit one file',
    summary: 'Claude gets a warning when another agent or session has just changed the same file.',
    switch: { kind: 'env', env: 'OMC_FILE_LOCKS', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Edit claims are written under the state directory of each worktree.',
      },
    ],
    surface: 'session',
    needs: [],
    docs: 'docs/HOOKS.md',
  },
  {
    id: 'subagent-questions',
    group: 'teams',
    title: 'Questions from subagents',
    summary: 'When an agent needs a decision from you, Claude is reminded to ask you and pass the answer on.',
    switch: { kind: 'env', env: 'OMC_SUBAGENT_QUESTIONS', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'writes-files',
        when: 'on',
        text: 'A question of a subagent is written to a file in the session state directory until the main session gets it.',
      },
    ],
    surface: 'session',
    needs: [],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'subagent-stop-gate',
    group: 'teams',
    title: 'Send agents back for a missing report',
    summary: 'An OMC agent that stops with no report, or an incomplete one, is sent back to write it, up to three times.',
    switch: { kind: 'env', env: 'OMC_SUBAGENT_STOP_GATE', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'blocks',
        when: 'on',
        text: 'A subagent that stops without its report is sent back, up to a reminder limit.',
      },
    ],
    surface: 'session',
    needs: [],
    docs: 'docs/HOOKS.md',
  },
  {
    id: 'subagent-report-strict',
    group: 'teams',
    title: 'Strict reading of final reports',
    summary: 'Record a critic\'s first VERDICT line, not a later quote; SUCCESSFULLY no longer skips the report check.',
    switch: { kind: 'env', env: 'OMC_SUBAGENT_REPORT_STRICT', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [],
    surface: 'session',
    needs: [],
    docs: 'docs/HOOKS.md',
  },
  {
    id: 'agent-reminder',
    group: 'teams',
    title: 'Agent for wide searches',
    summary: 'Shows once per session, after more than ten searches, that a wider search can go to an agent.',
    switch: { kind: 'env', env: 'OMC_AGENT_REMINDER', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [],
    surface: 'session',
    needs: [],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'herdr-bridge',
    group: 'teams',
    title: 'Show session status in Herdr',
    summary: 'Show in Herdr whether this Claude session works, waits for you or is blocked by a permission request.',
    switch: { kind: 'env', env: 'OMC_HERDR_BRIDGE', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'runs-program',
        when: 'on',
        text: 'At each session event the herdr program is run, or its socket is written to, to report the pane state.',
      },
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Writes a sequence file and one record per pane under adapters/herdr in the OMC state directory.',
      },
    ],
    surface: 'both',
    needs: [
      { kind: 'env', anyOf: ['HERDR_ENV'] },
      { kind: 'env', anyOf: ['HERDR_SOCKET_PATH', 'HERDR_BIN_PATH'] },
    ],
    docs: 'docs/HOOKS.md',
  },
  {
    id: 'mission-board-serve',
    group: 'teams',
    title: 'Mission board in the browser',
    summary: 'Show on a web page which agents and teams are working, and on what, while they run.',
    switch: { kind: 'env', env: 'OMC_MISSION_BOARD_SERVE', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'runs-program',
        when: 'on',
        text: 'omc mission-board --serve listens on a port. It binds 127.0.0.1 unless you pass --host, and another host needs --token.',
      },
    ],
    surface: 'cli',
    needs: [],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'conflict-hint',
    group: 'teams',
    title: 'Point out conflicts in a file',
    summary: 'When Claude opens a file with unresolved merge conflicts, tell it how many there are and where.',
    switch: { kind: 'env', env: 'OMC_CONFLICT_HINT', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [],
    surface: 'session',
    needs: [],
    docs: 'docs/HOOKS.md',
  },
  {
    id: 'handoff',
    group: 'teams',
    title: 'Continue from HANDOFF.md after /clear',
    summary: 'Load HANDOFF.md once after /clear. With OMC_HANDOFF=1, also keep a short note for each git branch.',
    switch: { kind: 'env', env: 'OMC_HANDOFF', on: '1', off: '0' },
    whenUnset: { state: 'on' },
    effects: [
      {
        kind: 'writes-files',
        when: 'on',
        text: 'A written HANDOFF.md leaves a marker in the OMC state directory; a clear that carries it over adds a TAKEN OVER line to the file.',
      },
      {
        kind: 'writes-files',
        when: 'on',
        text: 'With OMC_HANDOFF=1, the last reply of each turn is saved, masked, as a branch note in the OMC state directory.',
      },
    ],
    surface: 'session',
    needs: [],
    docs: 'docs/HOOKS.md',
  },
  {
    id: 'coordinator-mcp-mutations',
    group: 'teams',
    title: 'Start and steer other Claude sessions',
    summary: 'Give Claude tools to start, message and stop other sessions, and to answer what they ask.',
    switch: { kind: 'env', env: 'OMC_COORDINATOR_MCP_MUTATIONS', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'runs-program',
        when: 'on',
        text: 'start_session and the delegate tools start Claude sessions on this machine, only in directories under OMC_COORDINATOR_MCP_ROOTS.',
      },
      {
        kind: 'blocks',
        when: 'on',
        text: 'stop_session ends a registered session, and the work in it stops.',
      },
      {
        kind: 'costs-money',
        when: 'on',
        text: 'Prompts sent to a session, and new sessions, make model calls billed by their provider.',
      },
      {
        kind: 'removes-protection',
        when: 'on',
        text: 'Sessions added with register_session have no approval gates, and decide_permission can allow a request. register_session also needs coordinator.enabled in .omc-config.json.',
      },
    ],
    surface: 'session',
    needs: [
      { kind: 'env', anyOf: ['OMC_COORDINATOR_MCP_ROOTS'] },
      { kind: 'command', run: 'omc session-coordinator setup --client claude' },
    ],
    docs: 'docs/COORDINATOR.md',
  },
  {
    id: 'verdict-gate',
    group: 'teams',
    title: 'Require a verdict from chosen agents',
    summary: 'Send an agent type you list back once when its report has no clear VERDICT line, such as APPROVE.',
    switch: { kind: 'env', env: 'OMC_VERDICT_GATE', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'blocks',
        when: 'on',
        text: 'The stop of a listed agent is blocked once when its last message has no VERDICT line.',
      },
    ],
    surface: 'session',
    needs: [{ kind: 'env', anyOf: ['OMC_VERDICT_GATE_AGENTS'] }],
    docs: 'docs/HOOKS.md',
  },
  {
    id: 'team-container',
    group: 'teams',
    title: 'Run team workers in containers',
    summary: 'Each team worker runs in a Docker or Podman container and cannot reach the rest of your files.',
    switch: {
      kind: 'env',
      env: 'OMC_TEAM_EXECUTION_BACKEND',
      on: 'docker',
      off: 'host',
      modes: [
        { value: 'docker', label: 'Docker containers' },
        { value: 'podman', label: 'Podman' },
      ],
    },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'runs-program',
        when: 'on',
        text: 'Each team worker starts as a container run by docker or podman on this machine.',
      },
      {
        kind: 'writes-files',
        when: 'on',
        text: 'The workspace and state folder of a worker are mounted writable, and so is the shared git folder unless OMC_TEAM_CONTAINER_MASK_GIT=1; a hook written there can run on this machine.',
      },
    ],
    surface: 'cli',
    needs: [
      { kind: 'program', anyOf: ['docker', 'podman'] },
      { kind: 'env', anyOf: ['OMC_TEAM_CONTAINER_IMAGE'] },
    ],
    docs: 'docs/HOOKS.md',
  },
  {
    id: 'team-routing',
    group: 'teams',
    title: 'Program, model and account per role',
    summary: 'Decide which AI program and model does each kind of team work, for example Codex for all reviews.',
    switch: {
      kind: 'manual',
      howTo: 'Open omc.jsonc and set team.roleRouting to pick the model for each team role. An entry of team.accounts (user config only) is used only when a role names it in account. team.providerBilling marks each provider CLI as included or paid.',
    },
    whenUnset: { state: 'depends', note: 'The built-in routing applies until a value is set.' },
    effects: [
      {
        kind: 'sends-data',
        when: 'on',
        text: 'A role routed to a provider sends its prompts to that provider and account.',
      },
    ],
    surface: 'cli',
    needs: [],
    docs: 'docs/PROVIDER-WORKERS.md',
  },
  {
    id: 'team-runtime',
    group: 'teams',
    title: 'Settings for teams that get stuck',
    summary: 'Options and waiting times for teams whose workers start slowly, hang or leave programs running.',
    switch: {
      kind: 'manual',
      howTo: 'Set the OMC_TEAM_* variable in your shell before you start a team. The timeouts, the task lease, the container and the worktree mode also count in settings.json. OMC_TEAM_MULTIPLEXER is set in your shell only. The option below says what it changes.',
    },
    whenUnset: { state: 'depends', note: 'The built-in runtime settings apply until a variable is set.' },
    effects: [],
    surface: 'cli',
    needs: [],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'injection-scan',
    group: 'safety',
    title: 'Ask before suspicious commands',
    summary: 'Ask you before Claude makes a call that looks planted, such as a download piped into a shell.',
    switch: { kind: 'env', env: 'OMC_INJECTION_SCAN', on: 'on', off: 'off' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'blocks',
        when: 'on',
        text: 'A risky tool call is asked about, or refused in bypassPermissions and dontAsk modes where no question reaches anyone.',
      },
      {
        kind: 'sends-data',
        when: 'on',
        text: 'When OMC_INJECTION_CLASSIFIER_ENDPOINT is set, the text of each call that scores below the threshold goes to that endpoint.',
      },
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Each flagged call adds a row to injection-scan.jsonl in the Jev log directory; the text is not stored.',
      },
    ],
    surface: 'session',
    needs: [],
    docs: 'docs/HOOKS.md',
  },
  {
    id: 'observations',
    group: 'memory',
    title: 'Observations of tool calls',
    summary: 'Record each tool call in short form and have a small Claude model write notes from it for later sessions.',
    switch: { kind: 'env', env: 'OMC_OBSERVATIONS', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Each tool call adds a row to the observation queue in the OMC state directory.',
      },
      {
        kind: 'sends-data',
        when: 'on',
        text: 'The observer sends batches of these rows to a Claude call.',
      },
      {
        kind: 'costs-money',
        when: 'on',
        text: 'Each observer batch is a model call, billed by the provider of that Claude call.',
      },
      {
        kind: 'runs-program',
        when: 'on',
        text: 'At session start and end a detached observer process runs in the background.',
      },
    ],
    surface: 'both',
    needs: [{ kind: 'program', anyOf: ['claude'] }],
    docs: 'docs/HOOKS.md#observations-omc_observations',
  },
  {
    id: 'team-ops',
    group: 'teams',
    title: 'Team size, program and folders',
    summary: 'Set how many workers a team may have, which AI program they use and whether each gets its own folder.',
    switch: {
      kind: 'manual',
      howTo: 'Set the team.ops block in .claude/omc.jsonc or ~/.config/claude-omc/config.jsonc, e.g. {"team": {"ops": {"maxAgents": 10, "defaultAgentType": "codex", "worktreeMode": "detached", "multiplexer": "herdr", "costMode": "downgrade", "monitorIntervalMs": 30000, "shutdownTimeoutMs": 15000}}}. Only the keys you change are needed. maxAgents: an integer from 1 to 20 (default 20); omc team reads it. defaultAgentType: a built-in provider or a custom provider name (default claude); omc team uses it when the spec names no agent type (no spec, N or N:role). The project file cannot set it under OMC_TEAM_WORKER_PERMISSIONS=guarded or probe. worktreeMode: disabled or off (default: all workers share the leader checkout), detached (a detached worktree per worker) or branch or named (a branch omc-team/<team>/<worker> per worker); the leader checkout must be clean. OMC_TEAM_PR_FLOW=1 and auto-merge force branch mode. OMC_TEAM_WORKTREE_MODE overrides the config when it is set, even to an empty value. linkNodeModules: true (default false) links the packages of the leader node_modules into new worker worktrees; host backend only. It is skipped for workspaces and for different dependencies, and a worker then gets an instruction to install. A file edited inside a linked package also changes the leader package. The same switch applies to task folders from omc worktree create, where it defaults to true. multiplexer: tmux (default) or herdr, which runs the worker panes and the leader session in Herdr; herdr needs the herdr binary, at HERDR_BIN_PATH when that is an absolute path to an existing file, else on PATH. OMC_TEAM_MULTIPLEXER overrides the config when it is tmux or herdr; other values are ignored. costMode, monitorIntervalMs and shutdownTimeoutMs are instructions to the model in skills/team/SKILL.md; omc team does not read them.',
    },
    whenUnset: { state: 'depends', note: 'Defaults: at most 20 workers (up to 3 start when no count is given, fewer when the task splits into fewer parts, or as many as maxAgents when it is lower), claude, worktrees off, packages not linked, tmux, normal cost mode, 30 s task-list review, 30 s shutdown wait (omc team shutdown --timeout-ms <ms> overrides it for one run).' },
    effects: [
      {
        kind: 'blocks',
        when: 'on',
        text: 'omc team refuses a worker count above maxAgents, and the team skill caps N at it.',
      },
      {
        kind: 'writes-files',
        when: 'on',
        text: 'With a worktree mode set, each worker gets a git worktree under the OMC state root (.omc/ by default), in team/<team>/worktrees/<worker>.',
      },
    ],
    surface: 'both',
    needs: [],
    docs: 'skills/team/reference.md',
  },
  {
    id: 'host-load-gate',
    group: 'teams',
    title: 'Check for a busy computer first',
    summary: 'Warn you or refuse when omc team starts on a busy computer. Agents /team starts inside Claude go unchecked.',
    switch: {
      kind: 'env',
      env: 'OMC_HOST_LOAD_GATE',
      on: 'warn',
      off: '0',
      modes: [
        { value: 'warn', label: 'warn: one line on stderr, the start goes on' },
        { value: 'enforce', label: 'enforce: refuse the start with the reason' },
      ],
    },
    whenUnset: { state: 'depends', note: 'Off unless the gate switch, a threshold or OMC_MAX_SIBLING_SESSIONS is set. A set threshold warns.' },
    effects: [
      {
        kind: 'blocks',
        when: 'on',
        mode: 'enforce',
        text: 'A team start is refused with the reason when CPU load, free memory or sibling sessions pass their limits. Limits: OMC_HOST_LOAD_THRESHOLD (default: CPU count times 0.8), OMC_FREE_MEMORY_THRESHOLD (MB, default 256), OMC_MAX_SIBLING_SESSIONS (checked only when set; ended sessions count too).',
      },
    ],
    surface: 'both',
    needs: [],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'agent-cli-updates',
    group: 'teams',
    title: 'Check agent programs for new versions',
    summary: 'Shows agent programs your teams use with a newer version. OMC_AGENT_CLI_AUTO_UPDATE=1 updates them.',
    switch: { kind: 'env', env: 'OMC_AGENT_CLI_UPDATE_CHECK', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'sends-data',
        when: 'on',
        text: 'Asks the npm registry, PyPI and the servers that publish each agent program for its newest version, for each program used in the last 30 days.',
      },
      {
        kind: 'runs-program',
        when: 'on',
        text: 'A detached Node process runs at most once a day, and at once for an agent the last check did not cover. It starts each installed agent program with --version, and grok with its update check.',
      },
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Writes the agents used, their installed and latest versions and the time of the last check to agent-cli-updates.json in the OMC config folder.',
      },
    ],
    surface: 'both',
    needs: [],
    docs: 'docs/REFERENCE.md',
  },
];

const settings: SettingEntry[] = [
  { kind: 'value', name: 'OMC_HOST_LOAD_THRESHOLD', feature: 'host-load-gate', readByOmc: true },
  { kind: 'value', name: 'OMC_FREE_MEMORY_THRESHOLD', feature: 'host-load-gate', readByOmc: true },
  { kind: 'value', name: 'OMC_MAX_SIBLING_SESSIONS', feature: 'host-load-gate', readByOmc: true },
  {
    kind: 'option',
    name: 'OMC_HOST_LOAD_GATE_DISABLED',
    feature: 'host-load-gate',
    title: 'Turn the load check off',
    summary: 'Any value turns the check of a busy computer off, whatever the other settings say.',
    switch: {
      kind: 'manual',
      env: 'OMC_HOST_LOAD_GATE_DISABLED',
      howTo: 'Set OMC_HOST_LOAD_GATE_DISABLED to any non-empty value in your shell; 0 turns the gate off too. omc team does not read it from settings.json. Unset, the gate switch and the thresholds decide.',
    },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'removes-protection',
        when: 'on',
        text: 'Team starts are no longer measured or refused, even with the gate in enforce mode.',
      },
    ],
  },
  // a2a
  {
    kind: 'option',
    name: 'OMC_A2A_GUARD',
    feature: 'a2a',
    title: 'Guard peer messages both ways',
    summary: 'Check each message to and from a connected OMC for secrets and misuse, and send it encrypted.',
    switch: { kind: 'env', env: 'OMC_A2A_GUARD', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      { kind: 'costs-money', when: 'on', text: 'Each checked message costs one Claude call.' },
      { kind: 'sends-data', when: 'on', text: 'The text of each checked message is sent to that Claude call.' },
      { kind: 'blocks', when: 'on', text: 'An outgoing message that does not pass is not sent, an incoming one is held, and registry sends are refused.' },
    ],
  },
  {
    kind: 'option',
    name: 'OMC_A2A_PEERS',
    feature: 'a2a',
    title: 'Connect with other OMC installations',
    summary: 'Add and accept other OMC installations, and answer their messages with omc a2a serve.',
    switch: { kind: 'env', env: 'OMC_A2A_PEERS', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      { kind: 'sends-data', when: 'on', text: 'A knock sends your card to the address you give, and serve sends replies to accepted peers.' },
      { kind: 'runs-program', when: 'on', text: 'omc a2a serve listens on loopback and runs one claude -p for each message of an accepted peer.' },
      { kind: 'costs-money', when: 'on', text: 'Each of those runs uses model usage.' },
      { kind: 'writes-files', when: 'on', text: 'Writes the identity, trust and task files under the OMC state directory.' },
    ],
  },
  {
    kind: 'option',
    name: 'OMC_A2A_REQUIRE_CARD_SIGNATURE',
    feature: 'a2a',
    title: 'Require a signed agent card',
    summary: 'Refuse an agent added by web address when its card is not signed by someone you trust.',
    switch: { kind: 'env', env: 'OMC_A2A_REQUIRE_CARD_SIGNATURE', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'blocks',
        when: 'on',
        text: 'A registry or discovered agent card with no signature is refused; without trusted signers the card check fails. omc-a2a:// peer cards are not checked.',
      },
    ],
  },
  {
    kind: 'value',
    name: 'OMC_A2A_TRUSTED_SIGNERS',
    feature: 'a2a',
  },
  // acp
  {
    kind: 'option',
    name: 'OMC_ACP_AGENT',
    feature: 'acp',
    title: 'Use Claude with OMC from your editor',
    summary: 'Let an editor such as Zed, or a program on this computer, run Claude sessions with OMC.',
    switch: { kind: 'env', env: 'OMC_ACP_AGENT', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'runs-program',
        when: 'on',
        text: 'omc serve starts an HTTP server on 127.0.0.1, on the port you choose. It needs OMC_SERVE_TOKEN.',
      },
      {
        kind: 'costs-money',
        when: 'on',
        text: 'Each prompt from the editor or omc serve runs a Claude Agent SDK session, which uses model tokens.',
      },
    ],
  },
  {
    kind: 'value',
    name: 'OMC_ACP_MAX_MESSAGE_BYTES',
    feature: 'acp',
  },
  // agent CLI version check
  {
    kind: 'option',
    name: 'OMC_AGENT_CLI_AUTO_UPDATE',
    feature: 'agent-cli-updates',
    title: 'Update agent programs by themselves',
    summary: 'Updates an out-of-date agent program by itself when it is not running, after the check finds it.',
    switch: { kind: 'env', env: 'OMC_AGENT_CLI_AUTO_UPDATE', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'runs-program',
        when: 'on',
        text: 'Runs the install command of each out-of-date agent program that is not running. On Windows it only prints the command.',
      },
    ],
  },
  {
    kind: 'value',
    name: 'OMC_UPDATE_REGISTRY_BASE',
    feature: 'agent-cli-updates',
    readByOmc: true,
  },
  // delegate and agent types
  {
    kind: 'value',
    name: 'OMC_AGENT_EXTRA_DISALLOWED_TOOLS',
    feature: 'delegate',
  },
  {
    kind: 'value',
    name: 'OMC_AGENT_TYPE_DENY',
    feature: 'delegate',
  },
  {
    kind: 'option',
    name: 'OMC_AGENT_TYPE_DENY_MODE',
    feature: 'delegate',
    title: 'Refuse listed agent types',
    summary: 'Stop Claude from starting the agent types on your list, or only log each start.',
    switch: {
      kind: 'env',
      env: 'OMC_AGENT_TYPE_DENY_MODE',
      on: 'deny',
      off: 'off',
      modes: [
        { value: 'shadow', label: 'Log only' },
        { value: 'deny', label: 'Refuse the call' },
      ],
    },
    whenUnset: { state: 'off' },
    effects: [
      { kind: 'blocks', when: 'on', mode: 'deny', text: 'A call of a listed agent type is refused.' },
      { kind: 'writes-files', when: 'on', text: 'Both modes add one row per Agent or Task call to agent-type.jsonl in the Jev log directory.' },
    ],
  },
  // agent results
  {
    kind: 'value',
    name: 'OMC_AGENT_RESULT_RETENTION_DAYS',
    feature: 'agent-result',
  },
  // batch
  {
    kind: 'option',
    name: 'OMC_BATCH_AUTOCOLLECT',
    feature: 'batch',
    title: 'Collect batch results at start',
    summary: 'When a session starts, write the answers of finished batches into the project and show a line about them.',
    switch: { kind: 'env', env: 'OMC_BATCH_AUTOCOLLECT', on: '1', off: '0' },
    whenUnset: { state: 'depends', note: 'On while OMC_BATCH=1. Only 0 turns it off.' },
    effects: [
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Answers of finished batch tasks are written to their target files; an existing file is never overwritten.',
      },
    ],
  },
  // coordinator
  {
    kind: 'value',
    name: 'OMC_COORDINATOR_MCP_ROOTS',
    feature: 'coordinator-mcp-mutations',
  },
  {
    kind: 'value',
    name: 'OMC_COORDINATOR_MCP_WEBHOOK_URL',
    feature: 'coordinator-mcp-mutations',
  },
  // council
  {
    kind: 'value',
    name: 'OMC_COUNCIL_CHAIR_FALLBACK_MAX',
    feature: 'council',
  },
  {
    kind: 'value',
    name: 'OMC_COUNCIL_DIFF_BASE',
    feature: 'council',
  },
  {
    kind: 'value',
    name: 'OMC_COUNCIL_MAX_PARALLEL',
    feature: 'council',
  },
  {
    kind: 'value',
    name: 'OMC_COUNCIL_MAX_PARALLEL_CLAUDE',
    feature: 'council',
  },
  {
    kind: 'value',
    name: 'OMC_COUNCIL_MAX_PARALLEL_CODEX',
    feature: 'council',
  },
  {
    kind: 'value',
    name: 'OMC_COUNCIL_MAX_PARALLEL_GEMINI',
    feature: 'council',
  },
  {
    kind: 'value',
    name: 'OMC_COUNCIL_PROVIDER_MAX_PARALLEL',
    feature: 'council',
  },
  {
    kind: 'option',
    name: 'OMC_COUNCIL_PROVIDER_PROBE',
    feature: 'council',
    title: 'Check that the programs are installed',
    summary: 'Refuse a council before any paid call if a program you named with --providers is missing.',
    switch: { kind: 'env', env: 'OMC_COUNCIL_PROVIDER_PROBE', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'runs-program',
        when: 'on',
        text: 'Each provider named with --providers is run with --version before the council calls it.',
      },
    ],
  },
  {
    kind: 'option',
    name: 'OMC_COUNCIL_QUOTE_VERIFY',
    feature: 'council',
    title: 'Check quoted code',
    summary: 'Compare code that a council model quotes with the files and changes it was given. On by default.',
    switch: { kind: 'env', env: 'OMC_COUNCIL_QUOTE_VERIFY', on: '1', off: '0' },
    whenUnset: { state: 'on' },
    effects: [
      {
        kind: 'removes-protection',
        when: 'off',
        text: 'Code quotes in seat answers are no longer checked, so a made-up one is accepted.',
      },
    ],
  },
  {
    kind: 'option',
    name: 'OMC_COUNCIL_REQUIRE_CONTEXT',
    feature: 'council',
    title: 'Require the file you ask about',
    summary: 'Refuse a council question that names a path starting with /, ./, ../ or ~/ when no file is attached.',
    switch: { kind: 'env', env: 'OMC_COUNCIL_REQUIRE_CONTEXT', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'blocks',
        when: 'on',
        text: 'A task that names an artifact path without --context-file is refused.',
      },
    ],
  },
  {
    kind: 'option',
    name: 'OMC_COUNCIL_REQUIRE_GROUNDED_APPROVE',
    feature: 'council',
    title: 'Approval needs a real code quote',
    summary: 'Drop a council model\'s whole answer when it approves without quoting code from the material it was given.',
    switch: { kind: 'env', env: 'OMC_COUNCIL_REQUIRE_GROUNDED_APPROVE', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'blocks',
        when: 'on',
        text: 'An APPROVE answer without a verified quote is marked blind and rejected.',
      },
    ],
  },
  {
    kind: 'value',
    name: 'OMC_COUNCIL_ROSTER',
    feature: 'council',
  },
  // file locks
  {
    kind: 'value',
    name: 'OMC_FILE_LOCK_LEASE_SEC',
    feature: 'file-locks',
  },
  {
    kind: 'value',
    name: 'OMC_FILE_LOCK_WAIT_MS',
    feature: 'file-locks',
  },
  // fleet
  {
    kind: 'value',
    name: 'OMC_FLEET_AUTO_RELEASE_DAYS',
    feature: 'fleet',
  },
  {
    kind: 'value',
    name: 'OMC_FLEET_MAX_ROUNDS',
    feature: 'fleet',
  },
  // injection scan
  {
    kind: 'value',
    name: 'OMC_INJECTION_THRESHOLD',
    feature: 'injection-scan',
  },
  // notify (IRC, ntfy, Matrix)
  {
    kind: 'option',
    name: 'OMC_IRC_TLS',
    feature: 'irc',
    title: 'IRC over TLS',
    summary: 'Encrypt the connection to the IRC server (TLS). On by default.',
    switch: { kind: 'env', env: 'OMC_IRC_TLS', on: '1', off: '0' },
    whenUnset: { state: 'on' },
    effects: [
      {
        kind: 'removes-protection',
        when: 'off',
        text: 'The IRC connection is plain text: messages and the server password are not encrypted.',
      },
    ],
  },
  {
    kind: 'value',
    name: 'OMC_MATRIX_E2EE_MODE',
    feature: 'matrix',
  },
  {
    kind: 'value',
    name: 'OMC_MATRIX_HOMESERVER_URL',
    feature: 'matrix',
  },
  {
    kind: 'option',
    name: 'OMC_NTFY_MARKDOWN',
    feature: 'ntfy',
    title: 'ntfy messages as Markdown',
    summary: 'Send ntfy notices as Markdown, so that bold text and lists are shown as such.',
    switch: { kind: 'env', env: 'OMC_NTFY_MARKDOWN', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [],
  },
  // session archive (feature of another group)
  {
    kind: 'option',
    name: 'OMC_MIGRATE_LEGACY_STATE',
    feature: 'session-archive',
    title: 'Move over the old mission board file',
    summary: 'Copy only the old mission board file (mission-state.json) into the session folder; other state stays.',
    switch: { kind: 'env', env: 'OMC_MIGRATE_LEGACY_STATE', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'writes-files',
        when: 'on',
        text: 'mission-state.json from the legacy location is copied into the session folder, only when that copy is missing.',
      },
    ],
  },
  // memory (features of other groups)
  {
    kind: 'option',
    name: 'OMC_NOTION_AUTO_CREATE_PROPERTIES',
    feature: 'memory-publish',
    title: 'Create missing Notion properties',
    summary: 'Add the columns OMC fills in, such as Export Key and Type, when your Notion database lacks them.',
    switch: { kind: 'env', env: 'OMC_NOTION_AUTO_CREATE_PROPERTIES', on: 'true', off: 'false' },
    whenUnset: { state: 'on' },
    effects: [
      {
        kind: 'sends-data',
        when: 'on',
        text: 'Missing properties among Export Key, Type, Project, Concepts, Sources and Created are added to the Notion database.',
      },
    ],
  },
  {
    kind: 'value',
    name: 'OMC_NOTION_DATABASE_ID',
    feature: 'memory-publish',
    readByOmc: true,
  },
  {
    kind: 'value',
    name: 'OMC_NOTION_TOKEN',
    feature: 'memory-publish',
  },
  {
    kind: 'value',
    name: 'OMC_PERSISTENT_MODE_TIMEOUT_MS',
    feature: 'ralph-loop',
  },
  // subagents and channel
  {
    kind: 'value',
    name: 'OMC_SUBAGENT_TOKEN_LIMIT',
    feature: 'subagent-stop-gate',
  },
  {
    kind: 'value',
    name: 'OMC_TEAMS_DELIVERY_MODE',
    feature: 'teams',
  },
  {
    kind: 'value',
    name: 'OMC_TEAMS_WEBHOOK_URL',
    feature: 'teams',
  },
  {
    kind: 'value',
    name: 'OMC_TEAMS_APP_ID',
    feature: 'teams',
  },
  {
    kind: 'option',
    name: 'OMC_TEAMS_REQUIRE_MENTION',
    feature: 'teams',
    title: 'Require a mention in Teams groups',
    summary: 'In Teams groups and channels, read only the messages that mention the bot.',
    // notifications/platforms/teams.ts teamsSettings: unset, or any value but 0 and false, requires the mention
    switch: { kind: 'env', env: 'OMC_TEAMS_REQUIRE_MENTION', on: '1', off: '0', onAlso: ['true'], offAlso: ['false'] },
    whenUnset: { state: 'on' },
    effects: [
      {
        kind: 'removes-protection',
        when: 'off',
        text: 'Group and channel messages from senders in OMC_TEAMS_ALLOWED_USERS or the pairing file reach the bot without a mention; other senders stay refused. Direct messages are not affected.',
      },
    ],
  },
  // team container
  {
    kind: 'value',
    name: 'OMC_TEAM_CONTAINER_ENV',
    feature: 'team-container',
    readByOmc: true,
  },
  {
    kind: 'value',
    name: 'OMC_TEAM_CONTAINER_IMAGE',
    feature: 'team-container',
    readByOmc: true,
  },
  {
    kind: 'option',
    name: 'OMC_TEAM_CONTAINER_MASK_GIT',
    feature: 'team-container',
    title: 'Hide git from container workers',
    summary: 'Workers in containers cannot see or change the git data of the project, so they cannot commit.',
    switch: { kind: 'env', env: 'OMC_TEAM_CONTAINER_MASK_GIT', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'removes-protection',
        when: 'off',
        text: 'Container workers can write git hooks and config, which the leader then runs on the host.',
      },
      {
        kind: 'blocks',
        when: 'on',
        text: 'Container workers cannot commit: the shared git folder is replaced by an empty read-only mount.',
      },
    ],
  },
  {
    kind: 'value',
    name: 'OMC_TEAM_CONTAINER_MOUNTS',
    feature: 'team-container',
    readByOmc: true,
  },
  {
    kind: 'value',
    name: 'OMC_TEAM_CONTAINER_NETWORK',
    feature: 'team-container',
    readByOmc: true,
  },
  // team runtime
  {
    kind: 'option',
    name: 'OMC_TEAM_ALLOW_KILL_CURRENT_SESSION',
    feature: 'team-runtime',
    title: 'Let cleanup end your own session',
    summary: 'Let the cleanup of a team close its tmux session even while you are working in it.',
    switch: { kind: 'env', env: 'OMC_TEAM_ALLOW_KILL_CURRENT_SESSION', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'removes-protection',
        when: 'on',
        text: 'A team cleanup may end the tmux session you are typing in, and the work in it stops.',
      },
    ],
  },
  {
    kind: 'option',
    name: 'OMC_TEAM_AUTO_INTERRUPT_RETRY',
    feature: 'team-runtime',
    title: 'Resend a stuck prompt (cmux only)',
    summary: 'In cmux only: send a message once more when a worker was busy and did not take it.',
    switch: { kind: 'env', env: 'OMC_TEAM_AUTO_INTERRUPT_RETRY', on: '1', off: '0' },
    whenUnset: { state: 'on' },
    effects: [],
  },
  {
    kind: 'option',
    name: 'OMC_KEEP_TEAMS_AFTER_RESTART',
    feature: 'team-runtime',
    title: 'Keep teams after a restart',
    summary: 'Set to 1: old-session cleanup keeps its team after a restart and on Linux systemd shutdown.',
    switch: { kind: 'env', env: 'OMC_KEEP_TEAMS_AFTER_RESTART', on: '1', off: '0' },
    whenUnset: { state: 'depends', note: 'Off unless OMC_RECOVER=1, which keeps the team when this is unset or empty, so omc recover can resume it.' },
    effects: [],
  },
  {
    kind: 'option',
    name: 'OMC_PANE_RULES_UPDATE',
    feature: 'team-runtime',
    title: 'Update pane rules from GitHub',
    summary: 'Off by default. Set to 1: fetch newer screen rules from GitHub for teams with non-Claude workers.',
    switch: { kind: 'env', env: 'OMC_PANE_RULES_UPDATE', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'sends-data',
        when: 'on',
        text: 'Downloads the published rules from GitHub; no token and no project data are sent.',
      },
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Saves the downloaded rules and the time of each attempt in the pane-rules folder of the OMC state folder.',
      },
    ],
  },
  {
    kind: 'option',
    name: 'OMC_TEAM_MAIL_RETRY',
    feature: 'team-runtime',
    title: 'Retry team messages that stayed unsent',
    summary: 'Off by default. Set to 1: omc team wait and status resend unsent team messages to workers and the leader.',
    switch: { kind: 'env', env: 'OMC_TEAM_MAIL_RETRY', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [],
  },
  {
    kind: 'option',
    name: 'OMC_TEAM_LEADER_DRAFT_GUARD',
    feature: 'team-runtime',
    title: 'Keep your draft from team messages',
    summary: 'With OMC_TEAM_MAIL_RETRY=1, a team message waits while you have unsent text in the leader panel.',
    switch: { kind: 'env', env: 'OMC_TEAM_LEADER_DRAFT_GUARD', on: '1', off: '0' },
    whenUnset: { state: 'on' },
    effects: [],
  },
  {
    kind: 'value',
    name: 'OMC_TEAM_ENGAGED_PANE_RECHECK_MS',
    feature: 'team-runtime',
    readByOmc: true,
  },
  {
    kind: 'value',
    name: 'OMC_TEAM_MULTIPLEXER',
    feature: 'team-runtime',
  },
  {
    kind: 'option',
    name: 'OMC_TEAM_KILL_PANE_TREE',
    feature: 'team-runtime',
    title: 'Stop everything a worker started',
    summary: 'tmux only: when a worker is closed, also end the programs it started, such as a test server.',
    switch: { kind: 'env', env: 'OMC_TEAM_KILL_PANE_TREE', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'blocks',
        when: 'on',
        text: 'Before a tmux worker pane is cleaned up, the processes under it are signalled and stop.',
      },
    ],
  },
  {
    kind: 'option',
    name: 'OMC_TEAM_NO_RC',
    feature: 'team-runtime',
    title: 'Do not reload the shell start file',
    summary: 'Do not load .bashrc or .zshrc again when a worker starts. The pane\'s own shell may still read it.',
    switch: { kind: 'env', env: 'OMC_TEAM_NO_RC', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [],
  },
  {
    kind: 'option',
    name: 'OMC_TEAM_PREFLIGHT',
    feature: 'team-runtime',
    title: 'Check a team before its workers start',
    summary: 'Refuse a team start that would fail, such as Claude workers under the root account, before any pane opens.',
    switch: { kind: 'env', env: 'OMC_TEAM_PREFLIGHT', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'blocks',
        when: 'on',
        text: 'A team start that the check finds failing is refused before any worker opens.',
      },
      {
        kind: 'removes-protection',
        when: 'off',
        text: 'With the check off, a Claude worker under root is not refused early; it fails after its pane opens.',
      },
    ],
  },
  {
    kind: 'value',
    name: 'OMC_TEAM_PREFLIGHT_SKIP',
    feature: 'team-runtime',
    readByOmc: true,
  },
  {
    kind: 'value',
    name: 'OMC_TEAM_DISPATCH_LOCK_TIMEOUT_MS',
    feature: 'team-runtime',
    readByOmc: true,
  },
  {
    kind: 'option',
    name: 'OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS',
    feature: 'team-runtime',
    title: 'Do not count dead workers as alive',
    summary: 'In the advice of omc team status, a worker whose program has ended no longer counts as alive.',
    switch: { kind: 'env', env: 'OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [],
  },
  {
    kind: 'value',
    name: 'OMC_TEAM_READY_TIMEOUT_MS',
    feature: 'team-runtime',
    readByOmc: true,
  },
  {
    kind: 'option',
    name: 'OMC_TEAM_SERVER_DISABLE_AUTOSTART',
    feature: 'team-runtime',
    title: 'Keep the old team server off',
    summary: 'Stop the old team MCP server, if you added it by hand, from starting. Its tools then disappear.',
    switch: { kind: 'env', env: 'OMC_TEAM_SERVER_DISABLE_AUTOSTART', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'blocks',
        when: 'on',
        text: 'With this set, the team MCP server does not start, so its tools are unavailable.',
      },
    ],
  },
  {
    kind: 'value',
    name: 'OMC_TEAM_SHELL_READY_TIMEOUT_MS',
    feature: 'team-runtime',
    readByOmc: true,
  },
  {
    kind: 'value',
    name: 'OMC_TEAM_START_ACK_DECISION_TIMEOUT_MS',
    feature: 'team-runtime',
    readByOmc: true,
  },
  {
    kind: 'value',
    name: 'OMC_TEAM_START_ACK_TIMEOUT_MS',
    feature: 'team-runtime',
    readByOmc: true,
  },
  {
    kind: 'value',
    name: 'OMC_TEAM_START_SUBMIT_TIMEOUT_MS',
    feature: 'team-runtime',
    readByOmc: true,
  },
  {
    kind: 'option',
    name: 'OMC_TEAM_PHASE_STRICT_FAILURES',
    feature: 'team-runtime',
    title: 'Report a team as failed sooner',
    summary: 'Call the team failed when all work has stopped and a failed task has no tries left.',
    switch: { kind: 'env', env: 'OMC_TEAM_PHASE_STRICT_FAILURES', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [],
  },
  {
    kind: 'option',
    name: 'OMC_TEAM_STRICT_MANIFEST_READ',
    feature: 'team-runtime',
    title: 'Stop on a damaged team file',
    summary: 'Report an error when manifest.json of a team cannot be read, instead of using its other file.',
    switch: { kind: 'env', env: 'OMC_TEAM_STRICT_MANIFEST_READ', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'blocks',
        when: 'on',
        text: 'A corrupt manifest.json stops the team read with an error, even beside a valid config.',
      },
    ],
  },
  {
    kind: 'option',
    name: 'OMC_TEAM_TASK_FAILURE_LIMIT',
    feature: 'team-runtime',
    title: 'Limit retries of failed team tasks',
    summary: 'OMC counts failed team tasks. Retry, wait, status and the leader message use 3 failures unless a limit is set.',
    switch: {
      kind: 'manual',
      env: 'OMC_TEAM_TASK_FAILURE_LIMIT',
      off: '0',
      howTo: 'Set OMC_TEAM_TASK_FAILURE_LIMIT to a whole number from 1 to 100 in your shell before omc team starts. 0 turns the limit off: failures are still recorded, but nothing is refused, blocked or reported. Unset or any other value: retry, wait, status and the leader message use 3 failures, but claim-task is never refused.',
    },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Each failed task adds its failure to its task file. The limit is written to config.json and manifest.json at team start.',
      },
      {
        kind: 'writes-files',
        when: 'off',
        text: 'Each failed task still adds its failure to its task file. Unset: claim-task is never refused, and retry, wait, status and the leader message use 3 failures. 0: nothing refuses or reports.',
      },
      {
        kind: 'blocks',
        when: 'on',
        text: 'With a limit of 1 to 100 set at team start, retry, wait, status and the leader message act at that many failures, and claim-task refuses the task until omc team retry --override runs it again.',
      },
    ],
  },
  {
    kind: 'option',
    name: 'OMC_TEAM_ACP',
    feature: 'team-runtime',
    title: 'Run team workers over ACP',
    summary: 'Run the workers of the listed providers over an ACP session, not as their own CLI with a prompt.',
    switch: {
      kind: 'manual',
      env: 'OMC_TEAM_ACP',
      off: '0',
      howTo: 'Set OMC_TEAM_ACP to a comma-separated list of gemini, opencode and codex before omc team starts, e.g. gemini,codex. 0 or an empty value turns it off. An unknown name stops the start before any pane opens. A worker stays native, as its own CLI, when the launch needs what only that CLI gives: OMC_TEAM_EXECUTION_BACKEND set to docker or podman, OMC_SANDBOX_MODE, OMC_WORKER_BINARY_ATTEST=1, an unreadable ACP config or, for Codex, OMC_TEAM_WORKER_PERMISSIONS set to guarded or probe. The start prints the reason once per provider.',
    },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'runs-program',
        when: 'on',
        text: 'Each worker of a listed provider starts an ACP agent in its pane, and its tasks are sent to that agent over the session.',
      },
    ],
  },
  {
    kind: 'value',
    name: 'OMC_TEAM_TASK_LEASE_MS',
    feature: 'team-runtime',
    readByOmc: true,
  },
  {
    kind: 'value',
    name: 'OMC_TEAM_WORKER_ENV_PASSTHROUGH',
    feature: 'team-runtime',
  },
  {
    kind: 'value',
    name: 'OMC_TEAM_RESUME_BRANCH',
    feature: 'team-runtime',
  },
  {
    kind: 'value',
    name: 'OMC_PANE_RULES_FILE',
    feature: 'team-runtime',
  },
  {
    kind: 'option',
    name: 'OMC_TEAM_WORKER_PERMISSIONS',
    feature: 'team-read-guard',
    title: 'Permissions of team workers',
    summary: 'Take full rights away from Claude and Codex workers. What their rules do not allow is refused.',
    switch: {
      kind: 'env',
      env: 'OMC_TEAM_WORKER_PERMISSIONS',
      on: 'guarded',
      off: 'bypass',
      modes: [
        { value: 'guarded', label: 'guarded: no bypass; calls the profile does not allow are refused' },
        { value: 'probe', label: 'probe: keep the bypass only without a permission policy' },
      ],
    },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'removes-protection',
        when: 'off',
        text: 'Claude and Codex workers keep the approval bypass, so no profile refuses their shell and edit calls; other CLIs always keep it.',
      },
      {
        kind: 'blocks',
        when: 'on',
        mode: 'guarded',
        text: 'Writers too are refused what the profile and host rules do not allow, instead of being asked; the read guard covers only Claude.',
      },
    ],
  },
  {
    kind: 'option',
    name: 'OMC_TEAM_WORKER_NOTIFY',
    feature: 'notify',
    title: 'Session notices of team workers',
    summary: 'Team workers send start, idle, stop and end notices. Off silences them; questions and approvals still go out.',
    // notifications/index.ts teamWorkerQuiet: only OMC_TEAM_WORKER_NOTIFY === "0" silences those four events; the leader passes it on (team/model-contract.ts)
    switch: { kind: 'env', env: 'OMC_TEAM_WORKER_NOTIFY', on: '1', off: '0' },
    whenUnset: { state: 'on' },
    effects: [
      {
        kind: 'sends-data',
        when: 'on',
        text: 'Each team worker sends its start, idle, stop and end notices to the chat platforms you enabled.',
      },
    ],
  },
  {
    kind: 'option',
    name: 'OMC_TEAM_WORKER_REPORTS',
    feature: 'team-runtime',
    title: 'Report provider errors of workers',
    summary: 'When a usage limit or login problem stops a Claude worker, tell the leader and show it in omc team status.',
    switch: { kind: 'env', env: 'OMC_TEAM_WORKER_REPORTS', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'writes-files',
        when: 'on',
        text: 'The error code is written to provider-failure.json in the state folder of the worker, without the error details or the reply, and removed when a later turn ends normally.',
      },
      {
        kind: 'writes-files',
        when: 'on',
        text: 'The team leader gets one message about the error; the same error is not reported again for 10 minutes.',
      },
      {
        kind: 'blocks',
        when: 'on',
        text: 'A Claude worker that ends its turn with a task still in progress and no report to the leader is sent back once for each task claim.',
      },
      {
        kind: 'writes-files',
        when: 'on',
        text: 'That reminder is recorded in stop-report.json in the state folder of the worker, and the file stays there.',
      },
    ],
  },
  {
    kind: 'value',
    name: 'OMC_TEAM_WORKTREE_MODE',
    feature: 'team-runtime',
    readByOmc: true,
  },
  {
    kind: 'value',
    name: 'OMC_TEAM_ROLE_OVERRIDES',
    feature: 'team-routing',
  },
  // omc-jsonc keys (config file values)
  {
    kind: 'value',
    name: 'omc-jsonc:team.accounts',
    feature: 'team-routing',
  },
  {
    kind: 'value',
    name: 'omc-jsonc:team.customProviders',
    feature: 'team-custom-providers',
  },
  {
    kind: 'value',
    name: 'omc-jsonc:team.workerAllow',
    feature: 'team-read-guard',
  },
  {
    kind: 'value',
    name: 'omc-jsonc:requires.env',
    feature: 'team-runtime',
  },
  {
    kind: 'value',
    name: 'omc-jsonc:requires.bin',
    feature: 'team-runtime',
  },
  ...['maxAgents', 'defaultAgentType', 'worktreeMode', 'linkNodeModules', 'multiplexer', 'costMode', 'monitorIntervalMs', 'shutdownTimeoutMs'].map(
    (key): SettingEntry => configValue(`team.ops.${key}`, 'team-ops'),
  ),
  ...providerBilling,
  ...providerMinVersions,
  ...roleRouting,
];

// Names the code reads that the panel does not offer as switches: set for a child process, a test seam, or read by no production path.
const internal: GroupFile['internal'] = [
  {
    name: 'OMC_TEAM_SKIP_READY_WAIT',
    reason: 'Retired: read only by the deprecated scaleUp, which no command starts. OMC_TEAM_READY_TIMEOUT_MS sets the length of its readiness wait; it does not skip the wait.',
  },
  {
    name: 'OMC_AGENT_PREFLIGHT_CONTEXT_THRESHOLD',
    reason: 'Retired setting: session-start only reads it to print a notice that it has no effect.',
  },
  {
    name: 'OMC_COORDINATOR_GATE_DEADLINE_MS',
    reason: 'Deadline of the coordinator gate, read by scripts/coordinator-gate.mjs; the file comment names it for tests and the default applies otherwise.',
  },
  {
    name: 'OMC_COORDINATOR_SESSION_KEY',
    reason: 'The coordinator gives each coordinated session its key; the gate and the event log read it back. The user does not choose it.',
  },
  {
    name: 'OMC_FLEET_GH_FAIL_AFTER_SPAWN',
    reason: 'Makes a child publication fail on purpose in the fleet ingest script; it is a test switch.',
  },
  {
    name: 'OMC_FLEET_GH_TEST_PLATFORM',
    reason: 'Overrides the platform in the fleet start-identity probe; it is a test switch.',
  },
  {
    name: 'OMC_TEAM_IN_CONTAINER',
    reason: 'Set to 1 by the container launch for workers inside a container; the worktree paths read it.',
  },
  {
    name: 'OMC_TEAM_ROLE',
    reason: 'Set by the team launch for each worker; the read guard reads it to pick the worker role.',
  },
  {
    name: 'OMC_TEAM_READ_GUARD',
    reason: 'Set to 1 by the team launch for Claude read-only workers when OMC_TEAM_WORKER_PERMISSIONS is guarded or probe; the PreToolUse guard reads it. The panel switch is OMC_TEAM_WORKER_PERMISSIONS.',
  },
  {
    name: 'OMC_TEAM_NAME',
    reason: 'Set by the team launch for each worker to the team name; the hooks and the team API read it. The user does not set it.',
  },
  {
    name: 'OMC_TEAM_REMOTE_HOME',
    reason: 'Set by the remote worker start to the home directory of the remote worker; the team API then sends its requests to the outbox there. The user does not set it.',
  },
  {
    name: 'OMC_TEAM_STATE_ROOT',
    reason: 'Set by the team launch for each worker to the state root of the team; the team API and the advisor read it.',
  },
  {
    name: 'OMC_TEAM_WORKER',
    reason: 'Set by the team launch for each worker to team/worker; the guards and the team API read it.',
  },
  {
    name: 'OMC_TEAM_WORKER_TRANSPORT',
    reason: 'Set by the team launch for a worker that runs over ACP.',
  },
  {
    name: 'OMC_TEAM_WORKTREE_PATH',
    reason: 'Set by the team launch for each worker to its worktree; the advisor and the provider settings read it.',
  },
  {
    name: 'OMC_WORKER_LAUNCH_ATTEMPT_ID',
    reason: 'Set by the team launch for each worker to its launch attempt id, which the claims and the status of the worker carry as proof. The user does not set it.',
  },
  {
    name: 'OMC_PARALLEL_EXECUTION',
    reason: retiredReason('OMC_PARALLEL_EXECUTION'),
  },
  {
    name: 'OMC_COORDINATOR_PROBE_STARTER',
    reason: 'Overrides the program that the host probe scripts/coordinator-probe.mjs starts (default claude); a maintainer runs this probe by hand, and no feature of the panel covers it.',
  },
  {
    name: 'OMC_LOCK_DEBUG',
    reason: 'Prints each step of the mode state lock to stderr (src/lib/mode-state-io.ts), a diagnostic for maintainers; no feature of the panel owns it.',
  },
  {
    name: 'OMC_TEAM_LEADER_MAX_NUDGE_COUNT',
    reason: 'Read by maybeNudgeLeader in src/hooks/team-leader-nudge-hook.ts, which src/team/index.ts exports for programs; no command or hook calls it.',
  },
  {
    name: 'OMC_TEAM_LEADER_NUDGE_COOLDOWN_MS',
    reason: 'Read by maybeNudgeLeader in src/hooks/team-leader-nudge-hook.ts, which src/team/index.ts exports for programs; no command or hook calls it.',
  },
  {
    name: 'OMC_TEAM_LEADER_STALE_MS',
    reason: 'Read by checkLeaderStaleness in src/hooks/team-leader-nudge-hook.ts, which src/team/index.ts exports for programs; no command or hook calls it.',
  },
  {
    name: 'OMC_TEAM_SCALING_ENABLED',
    reason: 'Gate of scaleUp in src/team/scaling.ts; src/team/index.ts exports it for programs, and no command or hook calls it. scaleDown, used by omc team release, has no gate.',
  },
  {
    name: 'OMC_FLEET_GH_TOKEN',
    reason: 'Set by OMC on the gh wrapper processes it starts; the user never sets it.',
  },
];

const group: GroupFile = {
  features,
  settings,
  internal,
};

export default group;
