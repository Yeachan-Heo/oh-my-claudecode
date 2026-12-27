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
    title: 'Lean start for team workers',
    summary: 'A team worker skips the SessionStart advisories and notices.',
    switch: { kind: 'env', env: 'OMC_WORKER_LEAN_START', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'less-context',
        when: 'on',
        text: 'A session with OMC_TEAM_WORKER set gets no SessionStart advisories or notices when this switch is on.',
      },
    ],
    surface: 'session',
    needs: [],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'board',
    group: 'teams',
    title: 'Task board for named workers',
    summary: 'Adds omc board: a task list that named workers claim, finish and hand back.',
    switch: { kind: 'env', env: 'OMC_BOARD', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Keeps the board tasks and their claim locks under the project state folder, in state/board.',
      },
    ],
    surface: 'cli',
    needs: [],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'a2a',
    group: 'teams',
    title: 'Agent-to-agent messages',
    summary: 'Let this agent exchange messages with peer agents you have added, over the network.',
    switch: { kind: 'env', env: 'OMC_A2A', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'sends-data',
        when: 'on',
        text: 'Messages sent with a2a_send leave this machine for the peer you chose.',
      },
    ],
    surface: 'both',
    needs: [{ kind: 'env', anyOf: ['OMC_A2A_PEERS'] }],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'acp',
    group: 'teams',
    title: 'Run other coding agents',
    summary: 'Let this session hand a task to another coding agent with the acp_run tool.',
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
    ],
    surface: 'session',
    needs: [{ kind: 'listed', env: 'OMC_ENABLE_TOOLS', item: 'acp' }],
    docs: 'docs/ACP.md',
  },
  {
    id: 'agent-result',
    group: 'teams',
    title: 'Keep full agent results',
    summary: 'Save the full result of each agent so it can be read later with the agent_result tool.',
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
    summary: 'Add the structured result an agent hands back to the main session, cut to 4 KB.',
    switch: { kind: 'env', env: 'OMC_AGENT_YIELD', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'less-context',
        when: 'on',
        text: 'Claude reads a structured agent result cut to 4 KB; a longer result is shortened.',
      },
    ],
    surface: 'session',
    needs: [],
    docs: 'docs/HOOKS.md',
  },
  {
    id: 'delegate',
    group: 'teams',
    title: 'Delegation guard',
    summary: 'Refuse delegated agent calls that break the delegation rules of this session.',
    switch: { kind: 'env', env: 'OMC_DELEGATE', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'blocks',
        when: 'on',
        text: 'Delegated calls are refused at level 1 and hard-blocked at every level.',
      },
    ],
    surface: 'session',
    needs: [],
    docs: 'docs/DELEGATION-ENFORCER.md',
  },
  {
    id: 'fleet',
    group: 'teams',
    title: 'Pull request fleet',
    summary: 'Track your open pull requests and rearm them when their checks change.',
    switch: { kind: 'env', env: 'OMC_FLEET', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'git-or-github',
        when: 'on',
        text: 'Reads and updates pull requests on GitHub with the gh command.',
      },
    ],
    surface: 'cli',
    needs: [{ kind: 'program', anyOf: ['gh'] }],
    docs: 'docs/FEATURES.md',
  },
  {
    id: 'council',
    group: 'teams',
    title: 'Council of model seats',
    summary: 'Ask several model providers the same question and collect their answers for a decision.',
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
    ],
    surface: 'cli',
    needs: [{ kind: 'program', anyOf: ['codex', 'gemini', 'claude'] }],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'moa',
    group: 'teams',
    title: 'Mixture of agents model',
    summary: 'Answer a request by asking several reference models and merging their replies.',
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
        text: 'Each reference model receives the user and assistant text of the conversation.',
      },
    ],
    surface: 'session',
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
    summary: 'Run queued tasks in the background and show their results at the next session start.',
    switch: { kind: 'env', env: 'OMC_BATCH', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'costs-money',
        when: 'on',
        text: 'Batch tasks call providers and use up the budget set for them.',
      },
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Every batch task and its state are kept in the batch ledger under the OMC state directory.',
      },
    ],
    surface: 'both',
    needs: [],
    docs: 'docs/PROVIDER-WORKERS.md',
  },
  {
    id: 'team-report',
    group: 'teams',
    title: 'Team activity reports',
    summary: 'Write periodic reports of team activity from GitHub, and post them to Discord when a channel is set.',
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
        text: 'A report is posted to the Discord channel you give, with the bot token.',
      },
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Reports are stored in a database under the home folder (~/.omc/team-reports).',
      },
      {
        kind: 'runs-program',
        when: 'on',
        text: 'Registering a schedule with omc cron runs the report from the host scheduler.',
      },
    ],
    surface: 'cli',
    needs: [{ kind: 'program', anyOf: ['gh'] }],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'team-pr-flow',
    group: 'teams',
    title: 'Team workers deliver by pull request',
    summary: 'Team workers push only their own branch and may not merge pull requests.',
    switch: { kind: 'env', env: 'OMC_TEAM_PR_FLOW', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'blocks',
        when: 'on',
        text: 'Pushes of a team worker to other branches and gh pr merge are refused.',
      },
      {
        kind: 'git-or-github',
        when: 'on',
        text: 'Each worker is asked to push its branch omc-team/<team>/<worker> to origin and open a pull request with gh.',
      },
    ],
    surface: 'session',
    needs: [{ kind: 'program', anyOf: ['git'] }],
    docs: 'docs/TEAM-WORKTREE-MODE.md',
  },
  {
    id: 'team-phase-guard',
    group: 'teams',
    title: 'Team phase guard',
    summary: 'Refuse a team phase change that the task list does not allow.',
    switch: { kind: 'env', env: 'OMC_TEAM_PHASE_GUARD', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'blocks',
        when: 'on',
        text: 'A team phase change that the task list does not allow is refused.',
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
    summary: 'Hold read-only team workers to a read-only shell and to their own worker folder.',
    switch: { kind: 'env', env: 'OMC_TEAM_READ_GUARD', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'blocks',
        when: 'on',
        text: 'Edit and Bash calls of a read-only worker outside its profile are refused.',
      },
    ],
    surface: 'session',
    needs: [],
    docs: 'docs/PROVIDER-WORKERS.md',
  },
  {
    id: 'team-track-record',
    group: 'teams',
    title: 'Team routing by past results',
    summary: 'Pick each team task\'s worker from the results of earlier tasks, and record each result.',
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
    id: 'team-custom-providers',
    group: 'teams',
    title: 'Custom team providers',
    summary: 'Let team workers run custom providers that you define in your user config.',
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
    id: 'teams-auto-merge',
    group: 'teams',
    title: 'Merge team branches automatically',
    summary: 'Merge the branches of finished team workers without asking again.',
    switch: { kind: 'env', env: 'OMC_TEAMS_AUTO_MERGE', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'git-or-github',
        when: 'on',
        text: 'Worker branches of a finished team are merged into the base branch.',
      },
    ],
    surface: 'cli',
    needs: [{ kind: 'program', anyOf: ['git'] }],
    docs: 'docs/TEAM-WORKTREE-MODE.md',
  },
  {
    id: 'team-stack-base',
    group: 'teams',
    title: 'Stacked task branches',
    summary: 'Start each task branch from the branch of the task before it.',
    switch: { kind: 'env', env: 'OMC_TEAM_STACK_BASE', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'git-or-github',
        when: 'on',
        text: 'Task branches are created from the branch of an earlier task, not from the base branch.',
      },
    ],
    surface: 'cli',
    needs: [{ kind: 'program', anyOf: ['git'] }],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'file-locks',
    group: 'teams',
    title: 'Warn about shared file edits',
    summary: 'Warn an agent when another agent already holds an edit claim on the same file.',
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
    summary: 'Remind the main session to ask you when a subagent needs an answer.',
    switch: { kind: 'env', env: 'OMC_SUBAGENT_QUESTIONS', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [],
    surface: 'session',
    needs: [],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'subagent-stop-gate',
    group: 'teams',
    title: 'Subagent report before stop',
    summary: 'Send a subagent back to write its report before it is allowed to stop.',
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
    title: 'Strict critic verdict',
    summary: 'Read a critic\'s verdict from its first verdict line, not its last, in the review record.',
    switch: { kind: 'env', env: 'OMC_SUBAGENT_REPORT_STRICT', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [],
    surface: 'session',
    needs: [],
    docs: 'docs/HOOKS.md',
  },
  {
    id: 'herdr-bridge',
    group: 'teams',
    title: 'Herdr status bridge',
    summary: 'Report the state of this session to the Herdr window that runs it.',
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
    surface: 'session',
    needs: [
      { kind: 'env', anyOf: ['HERDR_ENV'] },
      { kind: 'env', anyOf: ['HERDR_SOCKET_PATH', 'HERDR_BIN_PATH'] },
    ],
    docs: 'docs/HOOKS.md',
  },
  {
    id: 'mission-board-serve',
    group: 'teams',
    title: 'Serve the mission board',
    summary: 'Serve the mission board over HTTP, on this machine only unless you give another host.',
    switch: { kind: 'env', env: 'OMC_MISSION_BOARD_SERVE', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'runs-program',
        when: 'on',
        text: 'omc mission board --serve listens on a port. It binds 127.0.0.1 unless you pass --host, and another host needs --token.',
      },
    ],
    surface: 'cli',
    needs: [],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'conflict-hint',
    group: 'teams',
    title: 'Hint for git conflict markers',
    summary: 'Tell the agent how many conflict blocks a file has when it reads that file.',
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
    title: 'Session handoff file',
    summary: 'Carry a HANDOFF.md file written in one session into the next session after a clear.',
    switch: { kind: 'env', env: 'OMC_HANDOFF', on: '1', off: '0' },
    whenUnset: { state: 'on' },
    effects: [
      {
        kind: 'writes-files',
        when: 'on',
        text: 'A written HANDOFF.md leaves a marker in the OMC state directory.',
      },
    ],
    surface: 'session',
    needs: [],
    docs: 'docs/HOOKS.md',
  },
  {
    id: 'coordinator-mcp-mutations',
    group: 'teams',
    title: 'Coordinator tools that change state',
    summary: 'Let the coordinator start, stop and message sessions, and answer their requests.',
    switch: { kind: 'env', env: 'OMC_COORDINATOR_MCP_MUTATIONS', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'runs-program',
        when: 'on',
        text: 'start_session and the delegate tools start Claude sessions on this machine.',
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
        text: 'Sessions added with register_session have no approval gates, and decide_permission can allow a request.',
      },
    ],
    surface: 'session',
    needs: [{ kind: 'config', file: 'omc-config', path: 'coordinator.enabled' }],
    docs: 'docs/COORDINATOR.md',
  },
  {
    id: 'verdict-gate',
    group: 'teams',
    title: 'Require a VERDICT line before stop',
    summary: 'Send a listed agent back once when its final report has no VERDICT line.',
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
    summary: 'Start team workers in Docker or Podman containers instead of on this machine.',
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
        text: 'Each team worker starts as a container run by docker or podman.',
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
    title: 'Team roles, providers and accounts',
    summary: 'Choose the agent, model, provider and account that each team role uses.',
    switch: {
      kind: 'manual',
      howTo: 'Open omc.jsonc and set team.roleRouting to pick the model for each team role. Set team.accounts and team.providerBilling for accounts and prices.',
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
    title: 'Team runtime settings',
    summary: 'Tune how team workers start, stop and recover. Each option below says what you get from it.',
    switch: {
      kind: 'manual',
      howTo: 'Set the OMC_TEAM_* variable in your shell before you start a team. The option below says what it changes.',
    },
    whenUnset: { state: 'depends', note: 'The built-in runtime settings apply until a variable is set.' },
    effects: [],
    surface: 'cli',
    needs: [],
    docs: 'docs/TEAM-MULTIPLEXER.md',
  },
  {
    id: 'injection-scan',
    group: 'safety',
    title: 'Scan tool calls for injection',
    summary: 'Score each tool call for prompt-injection patterns and ask about the risky ones.',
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
    ],
    surface: 'session',
    needs: [],
    docs: 'docs/HOOKS.md',
  },
  {
    id: 'observations',
    group: 'memory',
    title: 'Observations of tool calls',
    summary: 'Keep a compact record of each tool call, and let a background observer summarise it.',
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
    ],
    surface: 'session',
    needs: [{ kind: 'program', anyOf: ['claude'] }],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'team-ops',
    group: 'teams',
    title: 'Team runtime limits',
    summary: 'Worker cap, default agent, worktrees and multiplexer for omc team; cost mode and timings are model hints.',
    switch: {
      kind: 'manual',
      howTo: 'Set the team.ops block in .claude/omc.jsonc or ~/.config/claude-omc/config.jsonc, e.g. {"team": {"ops": {"maxAgents": 10, "defaultAgentType": "codex", "worktreeMode": "detached", "multiplexer": "herdr", "costMode": "downgrade", "monitorIntervalMs": 30000, "shutdownTimeoutMs": 15000}}}. Only the keys you change are needed. maxAgents: an integer from 1 to 20 (default 20); omc team reads it. defaultAgentType: a built-in provider or a custom provider name (default claude); omc team uses it when no worker spec is given (3 workers); a spec with only a count (N or N:role) starts claude workers. The project file cannot set it under OMC_TEAM_WORKER_PERMISSIONS=guarded or probe. worktreeMode: disabled or off (default: all workers share the leader checkout), detached (a detached worktree per worker) or branch or named (a branch omc-team/<team>/<worker> per worker); the leader checkout must be clean. OMC_TEAM_PR_FLOW=1 and auto-merge force branch mode. OMC_TEAM_WORKTREE_MODE overrides the config when it is set, even to an empty value. multiplexer: tmux (default) or herdr, which runs the worker panes and the leader session in Herdr; herdr needs the herdr binary, at HERDR_BIN_PATH when that is an absolute path, else on PATH. OMC_TEAM_MULTIPLEXER overrides the config when it is tmux or herdr; other values are ignored. costMode, monitorIntervalMs and shutdownTimeoutMs are instructions to the model in skills/team/SKILL.md; omc team does not read them.',
    },
    whenUnset: { state: 'depends', note: 'The defaults apply: 20 workers, agent type claude, worktrees off, tmux, normal cost mode, 30 s between task-list reviews, 15 s shutdown wait.' },
    effects: [
      {
        kind: 'blocks',
        when: 'on',
        text: 'omc team refuses a worker count above maxAgents, and the team skill caps N at it.',
      },
      {
        kind: 'writes-files',
        when: 'on',
        text: 'With a worktree mode set, each worker gets a git worktree under .omc/team/<team>/worktrees/<worker>.',
      },
    ],
    surface: 'both',
    needs: [],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'host-load-gate',
    group: 'teams',
    title: 'Host load gate for team starts',
    summary: 'Warn about or refuse a team start while the host is saturated. Thresholds below set the limits.',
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
];

const settings: SettingEntry[] = [
  { kind: 'value', name: 'OMC_HOST_LOAD_THRESHOLD', feature: 'host-load-gate' },
  { kind: 'value', name: 'OMC_FREE_MEMORY_THRESHOLD', feature: 'host-load-gate' },
  { kind: 'value', name: 'OMC_MAX_SIBLING_SESSIONS', feature: 'host-load-gate' },
  {
    kind: 'option',
    name: 'OMC_HOST_LOAD_GATE_DISABLED',
    feature: 'host-load-gate',
    title: 'Turn the host load gate off',
    summary: 'Any value turns the gate off, whatever the gate switch and the thresholds say.',
    switch: {
      kind: 'manual',
      env: 'OMC_HOST_LOAD_GATE_DISABLED',
      howTo: 'Set OMC_HOST_LOAD_GATE_DISABLED to 1 in the environment or in settings.json. Unset, the gate switch and the thresholds decide.',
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
    title: 'Check messages before they leave',
    summary: 'Check each message to a peer with a Claude call before it is sent.',
    switch: { kind: 'env', env: 'OMC_A2A_GUARD', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      { kind: 'costs-money', when: 'on', text: 'Each checked message costs one Claude call.' },
      { kind: 'sends-data', when: 'on', text: 'The text of each checked message is sent to that Claude call.' },
    ],
  },
  {
    kind: 'option',
    name: 'OMC_A2A_PEERS',
    feature: 'a2a',
    title: 'Peer commands',
    summary: 'Allow the peer commands: show your card, add and accept peers, knock, and serve messages from accepted peers.',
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
    summary: 'Refuse an A2A agent card that has no signature when trusted signers are set.',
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
    title: 'Run as an ACP agent for an editor',
    summary: 'Let an editor drive this agent over ACP, and let omc serve accept requests.',
    switch: { kind: 'env', env: 'OMC_ACP_AGENT', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'runs-program',
        when: 'on',
        text: 'omc serve starts an HTTP server on 127.0.0.1, on the port you choose. It needs OMC_SERVE_TOKEN.',
      },
    ],
  },
  {
    kind: 'value',
    name: 'OMC_ACP_MAX_MESSAGE_BYTES',
    feature: 'acp',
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
    summary: 'Log or refuse calls of the agent types on the deny list.',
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
    summary: 'Show the results of batch tasks that finished while no session was open.',
    switch: { kind: 'env', env: 'OMC_BATCH_AUTOCOLLECT', on: '1', off: '0' },
    whenUnset: { state: 'depends', note: 'On while OMC_BATCH=1. Only 0 turns it off.' },
    effects: [
      {
        kind: 'costs-money',
        when: 'on',
        text: 'At session start, open batch tasks can start and call providers, using up the batch budget.',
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
    kind: 'option',
    name: 'OMC_COUNCIL_PROVIDER_PROBE',
    feature: 'council',
    title: 'Check provider CLIs before a call',
    summary: 'Check that each provider named for the council is installed before any call is made.',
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
    title: 'Verify quotes in answers',
    summary: 'Check that the quotes in a seat answer appear in the context.',
    switch: { kind: 'env', env: 'OMC_COUNCIL_QUOTE_VERIFY', on: '1', off: '0' },
    whenUnset: { state: 'on' },
    effects: [
      {
        kind: 'removes-protection',
        when: 'off',
        text: 'Quotes in seat answers are no longer checked, so a made-up quote is accepted.',
      },
    ],
  },
  {
    kind: 'option',
    name: 'OMC_COUNCIL_REQUIRE_CONTEXT',
    feature: 'council',
    title: 'Require context for artifact paths',
    summary: 'Refuse a council task that names an artifact path without a context file.',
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
    title: 'Require grounded approvals',
    summary: 'Require an approval to carry a verified quote before it counts.',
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
    name: 'OMC_FLEET_GH_TOKEN',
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
    summary: 'Connect to the IRC server with TLS. Set 0 only if the server cannot use TLS.',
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
    summary: 'Send ntfy notifications with Markdown formatting.',
    switch: { kind: 'env', env: 'OMC_NTFY_MARKDOWN', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [],
  },
  // session archive (feature of another group)
  {
    kind: 'option',
    name: 'OMC_MIGRATE_LEGACY_STATE',
    feature: 'session-archive',
    title: 'Migrate legacy state',
    summary: 'Copy state files from the legacy location into the shared state directory.',
    switch: { kind: 'env', env: 'OMC_MIGRATE_LEGACY_STATE', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Legacy state files are copied into the shared state directory.',
      },
    ],
  },
  // memory (features of other groups)
  {
    kind: 'option',
    name: 'OMC_NOTION_AUTO_CREATE_PROPERTIES',
    feature: 'memory-publish',
    title: 'Create the Notion Export Key',
    summary: 'Add the Export Key property to the Notion database when it is missing.',
    switch: { kind: 'env', env: 'OMC_NOTION_AUTO_CREATE_PROPERTIES', on: 'true', off: 'false' },
    whenUnset: { state: 'on' },
    effects: [
      {
        kind: 'sends-data',
        when: 'on',
        text: 'The Export Key property is added to the Notion database on the first run.',
      },
    ],
  },
  {
    kind: 'value',
    name: 'OMC_NOTION_DATABASE_ID',
    feature: 'memory-publish',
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
  // team container
  {
    kind: 'value',
    name: 'OMC_TEAM_CONTAINER_ENV',
    feature: 'team-container',
  },
  {
    kind: 'value',
    name: 'OMC_TEAM_CONTAINER_IMAGE',
    feature: 'team-container',
  },
  {
    kind: 'option',
    name: 'OMC_TEAM_CONTAINER_MASK_GIT',
    feature: 'team-container',
    title: 'Hide git from container workers',
    summary: 'Hide the shared git folder from container workers, so they cannot change hooks the leader runs.',
    switch: { kind: 'env', env: 'OMC_TEAM_CONTAINER_MASK_GIT', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'removes-protection',
        when: 'off',
        text: 'Container workers can write git hooks and config, which the leader then runs on the host.',
      },
    ],
  },
  {
    kind: 'value',
    name: 'OMC_TEAM_CONTAINER_MOUNTS',
    feature: 'team-container',
  },
  {
    kind: 'value',
    name: 'OMC_TEAM_CONTAINER_NETWORK',
    feature: 'team-container',
  },
  // team runtime
  {
    kind: 'option',
    name: 'OMC_TEAM_ALLOW_KILL_CURRENT_SESSION',
    feature: 'team-runtime',
    title: 'Let cleanup end your own session',
    summary: 'Let a team cleanup end the tmux session you work in. Off, the cleanup refuses to.',
    switch: { kind: 'env', env: 'OMC_TEAM_ALLOW_KILL_CURRENT_SESSION', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'blocks',
        when: 'on',
        text: 'A team cleanup may end the tmux session you are typing in, and the work in it stops.',
      },
    ],
  },
  {
    kind: 'option',
    name: 'OMC_TEAM_AUTO_INTERRUPT_RETRY',
    feature: 'team-runtime',
    title: 'Resend the prompt to a busy worker',
    summary: 'When a worker stops mid-prompt, send its message again once, after clearing its input line.',
    switch: { kind: 'env', env: 'OMC_TEAM_AUTO_INTERRUPT_RETRY', on: '1', off: '0' },
    whenUnset: { state: 'on' },
    effects: [],
  },
  {
    kind: 'value',
    name: 'OMC_TEAM_ENGAGED_PANE_RECHECK_MS',
    feature: 'team-runtime',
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
    title: 'Stop processes of a worker pane',
    summary: 'When a worker pane is cleaned up, stop the processes it started, not only its main program.',
    switch: { kind: 'env', env: 'OMC_TEAM_KILL_PANE_TREE', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'blocks',
        when: 'on',
        text: 'Before a worker pane is cleaned up, the processes under it are signalled and stop.',
      },
    ],
  },
  {
    kind: 'option',
    name: 'OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS',
    feature: 'team-runtime',
    title: 'Nudge the leader about dead workers',
    summary: 'Also count workers that stopped responding when deciding whether to nudge the team leader.',
    switch: { kind: 'env', env: 'OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'costs-money',
        when: 'on',
        text: 'More nudges are typed into the leader pane, and each one starts another leader turn with model calls.',
      },
    ],
  },
  {
    kind: 'option',
    name: 'OMC_TEAM_NO_RC',
    feature: 'team-runtime',
    title: 'Skip the shell start file in panes',
    summary: 'Start worker panes without running your shell start file, so they begin with a clean setup.',
    switch: { kind: 'env', env: 'OMC_TEAM_NO_RC', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [],
  },
  {
    kind: 'option',
    name: 'OMC_TEAM_SERVER_DISABLE_AUTOSTART',
    feature: 'team-runtime',
    title: 'Start the team server yourself',
    summary: 'Do not start the team MCP server on its own. You start it when you need it.',
    switch: { kind: 'env', env: 'OMC_TEAM_SERVER_DISABLE_AUTOSTART', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [],
  },
  {
    kind: 'value',
    name: 'OMC_TEAM_SHELL_READY_TIMEOUT_MS',
    feature: 'team-runtime',
  },
  {
    kind: 'option',
    name: 'OMC_TEAM_SKIP_READY_WAIT',
    feature: 'team-runtime',
    title: 'Start workers without waiting',
    summary: 'Give new workers their first message without waiting for them to report ready.',
    switch: { kind: 'env', env: 'OMC_TEAM_SKIP_READY_WAIT', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [],
  },
  {
    kind: 'value',
    name: 'OMC_TEAM_START_SUBMIT_TIMEOUT_MS',
    feature: 'team-runtime',
  },
  {
    kind: 'option',
    name: 'OMC_TEAM_STRICT_MANIFEST_READ',
    feature: 'team-runtime',
    title: 'Stop on a broken team manifest',
    summary: 'A team manifest that cannot be read stops the read with an error, instead of being skipped.',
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
    kind: 'value',
    name: 'OMC_TEAM_TASK_LEASE_MS',
    feature: 'team-runtime',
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
    kind: 'option',
    name: 'OMC_TEAM_WORKER_PERMISSIONS',
    feature: 'team-read-guard',
    title: 'Permission profile of read-only workers',
    summary: 'Hold read-only team workers to the read guard (guarded or probe), or run them unchecked (bypass, the default).',
    switch: {
      kind: 'env',
      env: 'OMC_TEAM_WORKER_PERMISSIONS',
      on: 'guarded',
      off: 'bypass',
      modes: [
        { value: 'guarded', label: 'guarded: the read guard judges shell and edit calls' },
        { value: 'probe', label: 'Probe' },
      ],
    },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'removes-protection',
        when: 'off',
        text: 'Read-only team workers run unchecked: the guard does not judge their shell and edit calls.',
      },
    ],
  },
  {
    kind: 'value',
    name: 'OMC_TEAM_WORKTREE_MODE',
    feature: 'team-runtime',
  },
  {
    kind: 'option',
    name: 'OMC_TEAM_PHASE_STRICT_FAILURES',
    feature: 'team-phase-guard',
    title: 'Strict failure rules for team phases',
    summary: 'Count a task that failed with no retries left as permanently failed when the team phase is worked out.',
    switch: { kind: 'env', env: 'OMC_TEAM_PHASE_STRICT_FAILURES', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [],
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
  ...['maxAgents', 'defaultAgentType', 'worktreeMode', 'multiplexer', 'costMode', 'monitorIntervalMs', 'shutdownTimeoutMs'].map(
    (key): SettingEntry => configValue(`team.ops.${key}`, 'team-ops'),
  ),
  ...providerBilling,
  ...providerMinVersions,
  ...roleRouting,
];

// Names the code reads only to set them for a child process, or to switch a test seam; the user never sets them.
const internal: GroupFile['internal'] = [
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
    name: 'OMC_TEAM_STATE_ROOT',
    reason: 'Set by the team launch for each worker to the state root of the team; the team API and the advisor read it.',
  },
  {
    name: 'OMC_TEAM_WORKER',
    reason: 'Set by the team launch for each worker to team/worker; the guards and the team API read it.',
  },
  {
    name: 'OMC_TEAM_WORKTREE_PATH',
    reason: 'Set by the team launch for each worker to its worktree; the advisor and the provider settings read it.',
  },
  {
    name: 'OMC_PARALLEL_EXECUTION',
    reason: retiredReason('OMC_PARALLEL_EXECUTION'),
  },
];

const group: GroupFile = {
  features,
  settings,
  internal,
};

export default group;
