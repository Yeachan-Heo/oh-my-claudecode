/**
 * Feature panel entries of the group "Teams and agents": agents, delegation, teams, subagents and the switches that
 * the team runtime reads. A setting that belongs to a feature of another group names that feature by its id.
 */
import { retiredReason } from '../retired-reason.js';
const ROLE_FIELDS = {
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
const PROVIDERS = ['antigravity', 'blackbox', 'claude', 'codex', 'cursor', 'gemini', 'grok', 'opencode', 'openhands'];
/** A key of omc-jsonc that the team reads: one value per key, owned by a feature. */
const configValue = (path, feature) => ({ kind: 'value', name: `omc-jsonc:${path}`, feature });
const roleRouting = Object.entries(ROLE_FIELDS).flatMap(([role, fields]) => fields.map((field) => configValue(`team.roleRouting.${role}.${field}`, 'team-routing')));
const providerBilling = PROVIDERS.map((p) => configValue(`team.providerBilling.${p}`, 'team-routing'));
const providerMinVersions = PROVIDERS.map((p) => configValue(`team.providerMinVersions.${p}`, 'team-routing'));
const features = [
    {
        id: 'worker-lean-start',
        group: 'teams',
        title: 'Lean start for team workers',
        summary: 'Plugin only: team workers skip start notices, auto memory, wiki index, ralph restore, pending tasks, code map.',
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
        title: 'Task board for named workers',
        summary: 'Adds omc board; omc board run starts paid headless Claude sessions that edit the project.',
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
        title: 'Agent-to-agent messages',
        summary: 'Send tasks to A2A agents you add; omc a2a serve answers peers with paid claude -p runs.',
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
        summary: 'Hand a task to another coding agent; it bills your provider and its transcript is saved in .omc.',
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
        summary: 'Plugin only: add each foreground agent\'s agent_yield result to the caller context, cut to 4 KB if longer.',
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
        title: 'Delegate account guard',
        summary: 'Plugin only: limit MCP calls of a delegate service account by the levels in .omc/delegate.jsonc.',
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
        title: 'Pull request fleet',
        summary: 'Record PR fix-loop rounds, label the PR on GitHub, and hand a stuck one to a person with a comment.',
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
        title: 'Mixture of agents model',
        summary: 'Ask reference models first; they receive the chat text, tool calls and tool results (capped).',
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
        summary: 'Send source files to a paid batch API and write the answers into new files in your project.',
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
        summary: 'Report GitHub activity, also counting a Discord channel you name. Nothing is posted to Discord.',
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
        title: 'Team workers deliver by pull request',
        summary: 'Workers open PRs. Only Claude workers are blocked from gh pr merge; other CLIs can still run it.',
        switch: { kind: 'env', env: 'OMC_TEAM_PR_FLOW', on: '1', off: '0' },
        whenUnset: { state: 'off' },
        effects: [
            {
                kind: 'blocks',
                when: 'on',
                text: 'Pushes to other branches are refused for every worker: Claude workers by the PreToolUse guard, other CLIs by a git push guard. Claude workers are also refused gh pr merge. A completion without a PR: line is refused.',
            },
            {
                kind: 'git-or-github',
                when: 'on',
                text: 'Each worker is asked to push its branch omc-team/<team>/<worker> to origin and open a pull request with gh.',
            },
        ],
        surface: 'session',
        needs: [
            { kind: 'program', anyOf: ['git'] },
            { kind: 'program', anyOf: ['gh'] },
        ],
        docs: 'docs/TEAM-WORKTREE-MODE.md',
    },
    {
        id: 'team-phase-guard',
        group: 'teams',
        title: 'Team phase guard',
        summary: 'Refuse an early team-verify; more than max_fix_loops (default 3) fix loops moves the run to failed.',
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
        summary: 'Plugin only: under omc team, guards shell and edits of Claude read-only workers; Codex workers can edit.',
        switch: {
            kind: 'manual',
            howTo: 'Set OMC_TEAM_WORKER_PERMISSIONS to guarded or probe in your shell before omc team starts. The launcher then sets OMC_TEAM_READ_GUARD=1 for Claude read-only workers.',
        },
        whenUnset: { state: 'off' },
        effects: [
            {
                kind: 'blocks',
                when: 'on',
                text: 'Shell and edit calls of a Claude read-only worker outside its profile are refused. Codex and other CLIs are not covered.',
            },
        ],
        surface: 'session',
        needs: [],
        docs: 'docs/PROVIDER-WORKERS.md',
    },
    {
        id: 'team-track-record',
        group: 'teams',
        title: 'Team task track record',
        summary: 'Record the result of each team task per CLI and role. omc team still assigns tasks as you launch them.',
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
        title: 'Merge worker commits as they land',
        summary: 'Merge every worker commit into your current branch while the team runs, and rebase other workers.',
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
        title: 'Stacked task bases',
        summary: 'Let a task name base_task_id, so its worker fast-forwards to the commit of that task before it starts.',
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
        title: 'Strict reading of final reports',
        summary: 'Critic verdict is read from the first VERDICT line; the stop gate exempts only a whole-word SUCCESS.',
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
        title: 'Session handoff and branch note',
        summary: 'Plugin only: HANDOFF.md carries over after /clear. Set to 1, each turn is also saved as a branch note.',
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
        title: 'Coordinator tools that change state',
        summary: 'Let the coordinator start, stop and message sessions, and answer their requests.',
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
        summary: 'Run each team worker in a local Docker or Podman container; the git folder stays writable unless masked.',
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
        title: 'Team roles, providers and accounts',
        summary: 'Choose the agent, model, provider and account that each team role uses.',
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
        docs: 'docs/REFERENCE.md',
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
            {
                kind: 'runs-program',
                when: 'on',
                text: 'At session start and end a detached observer process runs in the background.',
            },
        ],
        surface: 'session',
        needs: [{ kind: 'program', anyOf: ['claude'] }],
        docs: 'docs/HOOKS.md#observations-omc_observations',
    },
    {
        id: 'team-ops',
        group: 'teams',
        title: 'Team runtime limits',
        summary: 'Worker cap, default agent, worktrees and multiplexer for omc team; cost mode and timings are model hints.',
        switch: {
            kind: 'manual',
            howTo: 'Set the team.ops block in .claude/omc.jsonc or ~/.config/claude-omc/config.jsonc, e.g. {"team": {"ops": {"maxAgents": 10, "defaultAgentType": "codex", "worktreeMode": "detached", "multiplexer": "herdr", "costMode": "downgrade", "monitorIntervalMs": 30000, "shutdownTimeoutMs": 15000}}}. Only the keys you change are needed. maxAgents: an integer from 1 to 20 (default 20); omc team reads it. defaultAgentType: a built-in provider or a custom provider name (default claude); omc team uses it when the spec names no agent type (no spec, N or N:role). The project file cannot set it under OMC_TEAM_WORKER_PERMISSIONS=guarded or probe. worktreeMode: disabled or off (default: all workers share the leader checkout), detached (a detached worktree per worker) or branch or named (a branch omc-team/<team>/<worker> per worker); the leader checkout must be clean. OMC_TEAM_PR_FLOW=1 and auto-merge force branch mode. OMC_TEAM_WORKTREE_MODE overrides the config when it is set, even to an empty value. multiplexer: tmux (default) or herdr, which runs the worker panes and the leader session in Herdr; herdr needs the herdr binary, at HERDR_BIN_PATH when that is an absolute path to an existing file, else on PATH. OMC_TEAM_MULTIPLEXER overrides the config when it is tmux or herdr; other values are ignored. costMode, monitorIntervalMs and shutdownTimeoutMs are instructions to the model in skills/team/SKILL.md; omc team does not read them.',
        },
        whenUnset: { state: 'depends', note: 'Defaults: at most 20 workers (3 start when no count is given, or as many as maxAgents when it is lower), claude, worktrees off, tmux, normal cost mode, 30 s task-list review, 15 s shutdown wait.' },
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
        title: 'Host load gate for team starts',
        summary: 'Warn or refuse a team start on a busy host. A set limit warns unless OMC_HOST_LOAD_GATE is 0 or off.',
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
const settings = [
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
        title: 'Guard peer messages both ways',
        summary: 'Scan messages both ways, seal them, and block or hold those a secret scan or claude -p does not pass.',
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
        summary: 'Let an editor or omc serve run Claude sessions here; they use model tokens and can run tools.',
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
        summary: 'At session start, write the answers of finished batches into project files; nothing new is submitted.',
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
        title: 'Check provider CLIs before a call',
        summary: 'Check each --providers name is installed before any call. It does not check roster names.',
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
        title: 'Verify code quotes in answers',
        summary: 'Check code-like backtick quotes (4-200 characters) against the context; prose quotes are not checked.',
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
        summary: 'An APPROVE needs a verified code quote, not from docs. Does nothing with OMC_COUNCIL_QUOTE_VERIFY=0.',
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
        title: 'Migrate the mission board state',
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
        summary: 'Add whichever of Export Key, Type, Project, Concepts, Sources and Created the database lacks.',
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
        summary: 'Only senders in OMC_TEAMS_ALLOWED_USERS or the pairing file get in; groups need a mention unless 0 or false.',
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
        summary: 'For a team in its own tmux session: let cleanup end it even when you are in it. Off, it refuses.',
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
        summary: 'In cmux only: resend once a message that stayed unsent after a busy pane became ready.',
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
        summary: 'tmux only: before a worker pane is cleaned up, stop every process under it, not only the worker.',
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
        title: 'Skip the shell rc file in panes',
        summary: 'Do not source your shell rc file in worker panes. Login profile files still run and may load it.',
        switch: { kind: 'env', env: 'OMC_TEAM_NO_RC', on: '1', off: '0' },
        whenUnset: { state: 'off' },
        effects: [],
    },
    {
        kind: 'value',
        name: 'OMC_TEAM_DISPATCH_LOCK_TIMEOUT_MS',
        feature: 'team-runtime',
    },
    {
        kind: 'option',
        name: 'OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS',
        feature: 'team-runtime',
        title: 'Leader hint: skip dead providers',
        summary: 'In the leader\'s hint, a worker with a dead provider is not alive, even when its pane is open.',
        switch: { kind: 'env', env: 'OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS', on: '1', off: '0' },
        whenUnset: { state: 'off' },
        effects: [],
    },
    {
        kind: 'value',
        name: 'OMC_TEAM_READY_TIMEOUT_MS',
        feature: 'team-runtime',
    },
    {
        kind: 'option',
        name: 'OMC_TEAM_SERVER_DISABLE_AUTOSTART',
        feature: 'team-runtime',
        title: 'Disable the team MCP server',
        summary: 'Stop a hand-registered team MCP server (deprecated) from connecting, so its tools are unavailable.',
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
    },
    {
        kind: 'value',
        name: 'OMC_TEAM_START_ACK_DECISION_TIMEOUT_MS',
        feature: 'team-runtime',
    },
    {
        kind: 'value',
        name: 'OMC_TEAM_START_ACK_TIMEOUT_MS',
        feature: 'team-runtime',
    },
    {
        kind: 'value',
        name: 'OMC_TEAM_START_SUBMIT_TIMEOUT_MS',
        feature: 'team-runtime',
    },
    {
        kind: 'option',
        name: 'OMC_TEAM_PHASE_STRICT_FAILURES',
        feature: 'team-runtime',
        title: 'Strict failure rules for team phase',
        summary: 'Fail the team once no task is pending, blocked or running and no failed task has retries left.',
        switch: { kind: 'env', env: 'OMC_TEAM_PHASE_STRICT_FAILURES', on: '1', off: '0' },
        whenUnset: { state: 'off' },
        effects: [],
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
        title: 'Permission profile of team workers',
        summary: 'Claude and Codex workers drop the approval bypass: guarded always, probe only with a policy. Default: keep.',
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
        kind: 'value',
        name: 'OMC_TEAM_WORKTREE_MODE',
        feature: 'team-runtime',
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
    ...['maxAgents', 'defaultAgentType', 'worktreeMode', 'multiplexer', 'costMode', 'monitorIntervalMs', 'shutdownTimeoutMs'].map((key) => configValue(`team.ops.${key}`, 'team-ops')),
    ...providerBilling,
    ...providerMinVersions,
    ...roleRouting,
];
// Names the code reads that the panel does not offer as switches: set for a child process, a test seam, or read by no production path.
const internal = [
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
        reason: 'Gate of scaleUp and scaleDown in src/team/scaling.ts; src/team/index.ts exports both for programs, and no command or hook calls them.',
    },
    {
        name: 'OMC_FLEET_GH_TOKEN',
        reason: 'Set by OMC on the gh wrapper processes it starts; the user never sets it.',
    },
];
const group = {
    features,
    settings,
    internal,
};
export default group;
