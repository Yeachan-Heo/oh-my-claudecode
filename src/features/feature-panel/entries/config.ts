/**
 * Config group: the keys of the three JSON config files (`.omc-config.json`, the global `config.json`, `omc.jsonc`), the
 * `telemetry` and `hud` commands, and the variables that switch or refine those keys. Keys that no installed hook or command
 * reaches are internal, with the reason; they are listed for wiring in the report.
 */

import type { GroupFile } from '../types.js';

const file: GroupFile = {
  features: [
    {
      id: 'coordinator',
      group: 'teams',
      title: 'Coordinate sessions',
      summary: 'Let the session coordinator register existing sessions and record their turns and events.',
      switch: { kind: 'config', file: 'omc-config', path: 'coordinator.enabled', on: true, off: false },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'writes-files',
          when: 'on',
          text: 'Writes the turns and session events of registered sessions under the OMC state directory.',
        },
      ],
      surface: 'session',
      needs: [
        { kind: 'command', run: 'omc session-coordinator setup --client claude' },
        { kind: 'env', anyOf: ['OMC_COORDINATOR_MCP_MUTATIONS'] },
        { kind: 'env', anyOf: ['OMC_COORDINATOR_MCP_ROOTS'] },
      ],
      docs: 'docs/COORDINATOR.md',
    },
    {
      id: 'deck',
      group: 'messages',
      title: 'Stream Deck pending actions',
      summary: 'Show what a session waits for on a Stream Deck, and reply to it with a key.',
      switch: { kind: 'config', file: 'omc-config', path: 'deck.enabled', on: true, off: false },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'writes-files',
          when: 'on',
          text: 'Writes the pending permission prompt or question of each session to a file, with the tool input kept as a digest.',
        },
      ],
      surface: 'both',
      needs: [{ kind: 'program', anyOf: ['cmux'] }],
      docs: 'docs/STREAMDECK.md',
    },
    {
      id: 'stop-callback-file',
      group: 'messages',
      title: 'Save session summary to a file',
      summary: 'Write a summary of each finished session to the file set in the legacy stop callback settings.',
      switch: { kind: 'config', file: 'omc-config', path: 'stopHookCallbacks.file.enabled', on: true, off: false },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'writes-files',
          when: 'on',
          text: 'Writes a summary of each finished session to the file named in stopHookCallbacks.file.path.',
        },
      ],
      surface: 'session',
      needs: [{ kind: 'config', file: 'omc-config', path: 'stopHookCallbacks.file.path' }],
      docs: 'docs/REFERENCE.md',
    },
    {
      id: 'stop-callback-telegram',
      group: 'messages',
      title: 'Send session summary to Telegram',
      summary: 'Post a summary of each finished session to Telegram, from the legacy stop callback settings.',
      switch: { kind: 'config', file: 'omc-config', path: 'stopHookCallbacks.telegram.enabled', on: true, off: false },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'sends-data',
          when: 'on',
          text: 'Sends a summary of each finished session to the Telegram chat set in stopHookCallbacks.telegram.',
        },
      ],
      surface: 'session',
      needs: [
        { kind: 'check', name: 'telegram-token' },
        { kind: 'config', file: 'omc-config', path: 'stopHookCallbacks.telegram.chatId' },
      ],
      docs: 'docs/REFERENCE.md',
    },
    {
      id: 'stop-callback-discord',
      group: 'messages',
      title: 'Send session summary to Discord',
      summary: 'Post a summary of each finished session to a Discord webhook, from the legacy stop callback settings.',
      switch: { kind: 'config', file: 'omc-config', path: 'stopHookCallbacks.discord.enabled', on: true, off: false },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'sends-data',
          when: 'on',
          text: 'Sends a summary of each finished session to the Discord webhook set in stopHookCallbacks.discord.',
        },
      ],
      surface: 'session',
      needs: [{ kind: 'config', file: 'omc-config', path: 'stopHookCallbacks.discord.webhookUrl' }],
      docs: 'docs/REFERENCE.md',
    },
    {
      id: 'stop-callback-slack',
      group: 'messages',
      title: 'Send session summary to Slack',
      summary: 'Post a summary of each finished session to a Slack webhook, from the legacy stop callback settings.',
      switch: { kind: 'config', file: 'omc-config', path: 'stopHookCallbacks.slack.enabled', on: true, off: false },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'sends-data',
          when: 'on',
          text: 'Sends a summary of each finished session to the Slack webhook set in stopHookCallbacks.slack.',
        },
      ],
      surface: 'session',
      needs: [{ kind: 'config', file: 'omc-config', path: 'stopHookCallbacks.slack.webhookUrl' }],
      docs: 'docs/REFERENCE.md',
    },
    {
      id: 'auto-upgrade-prompt',
      group: 'sessions',
      title: 'Upgrade command in the update notice',
      summary: 'On: the update notice offers /update to upgrade now. Off: it says to run omc update later.',
      switch: { kind: 'config', file: 'omc-config', path: 'autoUpgradePrompt', on: true, off: false },
      whenUnset: { state: 'on' },
      effects: [
        {
          kind: 'less-context',
          when: 'off',
          text: 'The update notice Claude reads names a different command: omc update instead of /update.',
        },
      ],
      surface: 'session',
      needs: [],
      docs: 'docs/REFERENCE.md',
    },
    {
      id: 'claude-md-management',
      group: 'sessions',
      title: 'Check CLAUDE.md OMC version',
      summary: 'Warn when the OMC version marker in CLAUDE.md is out of date. Off skips that check.',
      switch: { kind: 'config', file: 'omc-config', path: 'claudeMdEnabled', on: true, off: false },
      whenUnset: { state: 'on' },
      effects: [
        {
          kind: 'less-context',
          when: 'off',
          text: 'The CLAUDE.md version warning is left out of the session context.',
        },
      ],
      surface: 'session',
      needs: [],
      docs: 'docs/REFERENCE.md',
    },
    {
      id: 'bash-history',
      group: 'sessions',
      title: 'Record agent commands in shell history',
      summary: 'Append each Bash command the agent runs to ~/.bash_history, so you can recall it. Unix only.',
      switch: { kind: 'config', file: 'omc-config', path: 'bashHistory', on: true, off: false },
      whenUnset: { state: 'on' },
      effects: [
        {
          kind: 'writes-files',
          when: 'on',
          text: 'Appends each Bash command the agent runs to ~/.bash_history.',
        },
      ],
      surface: 'session',
      needs: [{ kind: 'platform', os: ['linux', 'darwin'] }],
      docs: 'docs/REFERENCE.md',
    },
    {
      id: 'code-simplifier',
      group: 'code',
      title: 'Simplify changed files after a turn',
      summary: 'After a turn that changed files, the agent is asked to simplify them. Set in the global config.json.',
      switch: { kind: 'config', file: 'global', path: 'codeSimplifier.enabled', on: true, off: false },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'runs-program',
          when: 'on',
          text: 'Starts the code simplifier as a child program at each Stop hook after a turn that changed files.',
        },
        {
          kind: 'costs-money',
          when: 'on',
          text: 'Each turn that changed files asks the agent for a simplification pass, which uses more model time.',
        },
        {
          kind: 'writes-files',
          when: 'on',
          text: 'Writes a trigger marker under the OMC state directory, so the reminder is asked once per turn.',
        },
      ],
      surface: 'session',
      needs: [],
      docs: 'docs/HOOKS.md',
    },
    {
      id: 'routing-force-inherit',
      group: 'models',
      title: 'Agents inherit the session model',
      summary: 'Agent calls without a model use the session model, and invalid model parameters are denied.',
      switch: {
        kind: 'config',
        file: 'omc-jsonc',
        path: 'routing.forceInherit',
        on: true,
        off: false,
        env: 'OMC_ROUTING_FORCE_INHERIT',
      },
      whenUnset: { state: 'depends', note: 'Turns on by itself for non-Claude providers, such as Bedrock or a LiteLLM proxy.' },
      effects: [
        {
          kind: 'blocks',
          when: 'on',
          text: 'Agent calls with an invalid model parameter are denied while the session model is inherited.',
        },
      ],
      surface: 'both',
      needs: [],
      docs: 'docs/FEATURES.md',
    },
    {
      id: 'autopilot-workflows',
      group: 'planning',
      title: 'Named autopilot workflows',
      summary: 'Run /autopilot --workflow <name> <task> to use a stage profile from autopilot.workflows.',
      switch: {
        kind: 'manual',
        howTo:
          'Define profiles under autopilot.workflows in omc.jsonc, then run /autopilot --workflow <name> <task>. Needs Linux.',
      },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'costs-money',
          when: 'on',
          text: 'Each stage of a workflow run is an agent turn, so a run uses model time.',
        },
      ],
      surface: 'session',
      needs: [
        { kind: 'platform', os: ['linux'] },
        { kind: 'program', anyOf: ['flock'] },
        { kind: 'config', file: 'omc-jsonc', path: 'autopilot.workflows' },
      ],
      docs: 'docs/REFERENCE.md',
    },
    {
      id: 'bash-intercept',
      group: 'code',
      title: 'Steer Bash to dedicated tools',
      summary: 'Refuse or rewrite Bash commands that a dedicated tool does better, such as cat, sed and grep.',
      switch: {
        kind: 'manual',
        env: 'OMC_BASH_INTERCEPT',
        off: '',
        howTo:
          'Set OMC_BASH_INTERCEPT to a comma list of rules: cat, sed, search, tail, tail-strip, head. Empty or unset turns it off.',
      },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'blocks',
          when: 'on',
          text: 'Refuses cat, sed and grep commands that the Read, Edit or Grep tool covers.',
        },
        {
          kind: 'less-context',
          when: 'on',
          text: 'The tail-strip and head rules drop the last segment of some pipelines, so the agent sees a shorter result.',
        },
      ],
      surface: 'session',
      needs: [],
      docs: 'docs/HOOKS.md#bash-intercept-pre-tool-enforcermjs',
    },
    {
      id: 'guards-sentinel',
      group: 'safety',
      title: 'Gate team runs on readiness',
      summary: 'Hold the team gate until the sentinel log passes its readiness thresholds.',
      switch: { kind: 'config', file: 'omc-jsonc', path: 'guards.sentinel.enabled', on: true, off: false },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'blocks',
          when: 'on',
          text: 'The team gate stays closed until the sentinel readiness checks pass.',
        },
      ],
      surface: 'session',
      needs: [],
      docs: 'docs/HOOKS.md',
    },
    {
      id: 'security-restrict-tool-paths',
      group: 'safety',
      title: 'Limit AST tools to the project',
      summary: 'Refuse AST search and replace, and file-path tools, on paths outside the project root.',
      switch: { kind: 'config', file: 'omc-jsonc', path: 'security.restrictToolPaths', on: true, off: false },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'blocks',
          when: 'on',
          text: 'ast_grep_search and ast_grep_replace refuse paths outside the project root. Tools that take a file path (media, vision, SQLite, archive, artifact folders) refuse files outside it too.',
        },
        {
          kind: 'removes-protection',
          when: 'off',
          text: 'AST search and replace, and file-path tools, can reach paths outside the project root.',
        },
      ],
      surface: 'session',
      needs: [],
      docs: 'docs/TOOLS.md',
    },
    {
      id: 'security-python-sandbox',
      group: 'safety',
      title: 'Sandbox the Python REPL',
      summary: 'Refuse research_exec while on. The Python REPL restrictions do not depend on this key.',
      switch: { kind: 'config', file: 'omc-jsonc', path: 'security.pythonSandbox', on: true, off: false },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'blocks',
          when: 'on',
          text: 'research_exec refuses to run while this is on; python_repl is not affected.',
        },
        {
          kind: 'removes-protection',
          when: 'off',
          text: 'research_exec runs again. The Python REPL restrictions apply in both states.',
        },
      ],
      surface: 'session',
      needs: [],
      docs: 'docs/TOOLS.md',
    },
    {
      id: 'security-disable-remote-mcp',
      group: 'safety',
      title: 'Block remote MCP servers',
      summary: 'Refuse remote MCP servers: omc mcp add and remote calls, Exa and Context7, and the http or sse servers of skills.',
      switch: { kind: 'config', file: 'omc-jsonc', path: 'security.disableRemoteMcp', on: true, off: false },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'blocks',
          when: 'on',
          text: 'omc mcp add is refused, omc mcp does not connect to a remote URL, Exa and Context7 are left out of omc serve and ACP sessions, and skill servers over http or sse are not connected.',
        },
        {
          kind: 'removes-protection',
          when: 'off',
          text: 'omc mcp can add servers and call remote URLs; Exa, Context7 and remote servers of skills are available.',
        },
        {
          kind: 'sends-data',
          when: 'off',
          text: 'omc mcp calls to a remote URL leave the machine.',
        },
      ],
      surface: 'session',
      needs: [],
      docs: 'docs/REFERENCE.md',
    },
    {
      id: 'security-disable-external-llm',
      group: 'safety',
      title: 'Block external LLM providers',
      summary: 'Refuse external LLM providers: non-Claude workers, omc ask, media, vision and external memory, and remote Jev, embedding and background-model endpoints.',
      switch: { kind: 'config', file: 'omc-jsonc', path: 'security.disableExternalLLM', on: true, off: false },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'blocks',
          when: 'on',
          text: 'Refuses non-Claude workers, omc ask and aside, council seats other than claude, media, vision, TTS, X read, voice calls, ACP aliases other than claude and external memory. Remote Jev, embedding and background-model addresses are refused; loopback addresses still run. Web search still runs.',
        },
        {
          kind: 'removes-protection',
          when: 'off',
          text: 'External LLM providers can be called.',
        },
        {
          kind: 'sends-data',
          when: 'off',
          text: 'Prompts and inputs can leave the machine for external LLM providers.',
        },
      ],
      surface: 'session',
      needs: [],
      docs: 'docs/REFERENCE.md',
    },
    {
      id: 'teleport-symlink-node-modules',
      group: 'git',
      title: 'Link node_modules in new worktrees',
      summary: 'Link the parent repo node_modules into a new worktree when package.json matches.',
      switch: { kind: 'config', file: 'omc-jsonc', path: 'teleport.symlinkNodeModules', on: true, off: false },
      whenUnset: { state: 'on' },
      effects: [
        {
          kind: 'writes-files',
          when: 'on',
          text: 'Creates a node_modules symlink in the new worktree that points to the parent repo.',
        },
        {
          kind: 'runs-program',
          when: 'off',
          text: 'Installs the dependencies into the new worktree with the package manager instead of linking them.',
        },
        {
          kind: 'writes-files',
          when: 'off',
          text: 'Writes the installed dependencies into the new worktree.',
        },
      ],
      surface: 'cli',
      needs: [{ kind: 'program', anyOf: ['git'] }],
      docs: 'docs/REFERENCE.md',
    },
    {
      id: 'telemetry',
      group: 'sessions',
      title: 'Anonymous update telemetry',
      summary: 'Send anonymous update events with a random install ID. Off by default; OMC_DISABLE_TELEMETRY=1 wins.',
      switch: { kind: 'command', adapter: 'telemetry' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'sends-data',
          when: 'on',
          text: 'Sends update check and install events with a random install ID to the telemetry endpoint.',
        },
      ],
      surface: 'both',
      needs: [{ kind: 'config', file: 'omc-config', path: 'telemetry.endpoint' }],
      docs: 'docs/REFERENCE.md#update-telemetry',
    },
    {
      id: 'hud',
      group: 'sessions',
      title: 'OMC status line (HUD)',
      summary: 'Show the OMC HUD as the status line of Claude Code sessions.',
      switch: { kind: 'command', adapter: 'hud' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'runs-program',
          when: 'on',
          text: 'Runs the HUD renderer as the status line command, on each refresh of the status line.',
        },
        {
          kind: 'writes-files',
          when: 'on',
          text: 'Sets the statusLine entry of the Claude settings file to the OMC HUD.',
        },
      ],
      surface: 'session',
      needs: [{ kind: 'command', run: '/oh-my-claudecode:hud setup' }],
      docs: 'docs/REFERENCE.md#configure-hud-statusline',
    },
  ],
  settings: [
    // Tool policies: one option per rule of POLICIES in scripts/lib/tool-policy-catalog.mjs. A rule is on only when a switch
    // file names it, and it logs only in observe mode.
    {
      kind: 'option',
      name: 'policy:block-sudo',
      feature: 'tool-policies',
      title: 'Refuse sudo',
      summary: 'Refuse sudo commands, also behind env, timeout or bash -c.',
      switch: { kind: 'command', adapter: 'policy', item: 'block-sudo' },
      whenUnset: { state: 'off' },
      effects: [
        { kind: 'blocks', when: 'on', text: 'Refuses sudo, which runs the command as another user.' },
        { kind: 'removes-protection', when: 'off', text: 'sudo commands run without the check.' },
      ],
    },
    {
      kind: 'option',
      name: 'policy:block-rm-rf',
      feature: 'tool-policies',
      title: 'Refuse recursive rm',
      summary: 'Refuse a recursive rm outside the directories the policy allows.',
      switch: { kind: 'command', adapter: 'policy', item: 'block-rm-rf' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'blocks',
          when: 'on',
          text: 'Refuses a recursive rm outside the allowed directories; in auto mode or a careful session it asks instead.',
        },
        { kind: 'removes-protection', when: 'off', text: 'A recursive rm runs without the directory check.' },
      ],
    },
    {
      kind: 'option',
      name: 'policy:block-sql-destructive',
      feature: 'tool-policies',
      title: 'Refuse destructive SQL',
      summary: 'Refuse SQL that drops, truncates or deletes without WHERE.',
      switch: { kind: 'command', adapter: 'policy', item: 'block-sql-destructive' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'blocks',
          when: 'on',
          text: 'Refuses SQL that drops, truncates or deletes without WHERE; in auto mode or a careful session it asks instead.',
        },
        { kind: 'removes-protection', when: 'off', text: 'Destructive SQL reaches psql, mysql, mariadb or sqlite3 unchecked.' },
      ],
    },
    {
      kind: 'option',
      name: 'policy:block-curl-pipe-sh',
      feature: 'tool-policies',
      title: 'Refuse downloads piped to a shell',
      summary: 'Refuse download output piped into a shell or an interpreter.',
      switch: { kind: 'command', adapter: 'policy', item: 'block-curl-pipe-sh' },
      whenUnset: { state: 'off' },
      effects: [
        { kind: 'blocks', when: 'on', text: 'Refuses input piped into a shell or an interpreter, such as curl ... | sh.' },
        { kind: 'removes-protection', when: 'off', text: 'Downloads piped into a shell run without the check.' },
      ],
    },
    {
      kind: 'option',
      name: 'policy:block-var-exec',
      feature: 'tool-policies',
      title: 'Refuse commands named by a variable',
      summary: 'Refuse a command whose name comes from a variable or a substitution.',
      switch: { kind: 'command', adapter: 'policy', item: 'block-var-exec' },
      whenUnset: { state: 'off' },
      effects: [
        { kind: 'blocks', when: 'on', text: 'Refuses a command whose name comes from a variable or a substitution.' },
        { kind: 'removes-protection', when: 'off', text: 'Commands named by a variable run without the check.' },
      ],
    },
    {
      kind: 'option',
      name: 'policy:block-chmod-777',
      feature: 'tool-policies',
      title: 'Refuse world-writable chmod',
      summary: 'Refuse chmod that makes a file writable by everyone.',
      switch: { kind: 'command', adapter: 'policy', item: 'block-chmod-777' },
      whenUnset: { state: 'off' },
      effects: [
        { kind: 'blocks', when: 'on', text: 'Refuses chmod that makes a file world-writable.' },
        { kind: 'removes-protection', when: 'off', text: 'A world-writable chmod runs without the check.' },
      ],
    },
    {
      kind: 'option',
      name: 'policy:infra-kubectl-delete',
      feature: 'tool-policies',
      title: 'Refuse kubectl delete',
      summary: 'Refuse kubectl delete, which removes cluster objects.',
      switch: { kind: 'command', adapter: 'policy', item: 'infra-kubectl-delete' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'blocks',
          when: 'on',
          text: 'Refuses kubectl delete, which removes cluster objects; in auto mode or a careful session it asks instead.',
        },
        { kind: 'removes-protection', when: 'off', text: 'kubectl delete runs without the check.' },
      ],
    },
    {
      kind: 'option',
      name: 'policy:infra-terraform-destroy',
      feature: 'tool-policies',
      title: 'Refuse terraform destroy',
      summary: 'Refuse terraform destroy, which removes the infrastructure of the state.',
      switch: { kind: 'command', adapter: 'policy', item: 'infra-terraform-destroy' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'blocks',
          when: 'on',
          text: 'Refuses terraform destroy; in auto mode or a careful session it asks instead.',
        },
        { kind: 'removes-protection', when: 'off', text: 'terraform destroy runs without the check.' },
      ],
    },
    {
      kind: 'option',
      name: 'policy:infra-docker-destroy',
      feature: 'tool-policies',
      title: 'Refuse docker rm -f and prune',
      summary: 'Refuse docker rm -f and docker system prune.',
      switch: { kind: 'command', adapter: 'policy', item: 'infra-docker-destroy' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'blocks',
          when: 'on',
          text: 'Refuses docker rm -f and docker system prune, which remove containers, images or volumes; in auto mode or a careful session it asks instead.',
        },
        { kind: 'removes-protection', when: 'off', text: 'docker rm -f and docker system prune run without the check.' },
      ],
    },
    {
      kind: 'option',
      name: 'policy:infra-cloud-delete',
      feature: 'tool-policies',
      title: 'Refuse cloud delete calls',
      summary: 'Refuse delete and remove calls of the aws, gcloud and az CLIs.',
      switch: { kind: 'command', adapter: 'policy', item: 'infra-cloud-delete' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'blocks',
          when: 'on',
          text: 'Refuses delete and remove calls of the aws, gcloud and az CLIs; in auto mode or a careful session it asks instead.',
        },
        { kind: 'removes-protection', when: 'off', text: 'Cloud CLI delete calls run without the check.' },
      ],
    },
    {
      kind: 'option',
      name: 'policy:protect-env-files',
      feature: 'tool-policies',
      title: 'Protect .env files',
      summary: 'Refuse reads and edits of .env files; .env.example stays allowed.',
      switch: { kind: 'command', adapter: 'policy', item: 'protect-env-files' },
      whenUnset: { state: 'off' },
      effects: [
        { kind: 'blocks', when: 'on', text: 'Refuses Read, Edit, Write, Grep and Bash access to .env files.' },
        { kind: 'removes-protection', when: 'off', text: 'The agent can read and edit .env secret files.' },
      ],
    },
    {
      kind: 'option',
      name: 'policy:block-outside-project',
      feature: 'tool-policies',
      title: 'Refuse writes outside the project',
      summary: 'Refuse writes that reach outside the project root.',
      switch: { kind: 'command', adapter: 'policy', item: 'block-outside-project' },
      whenUnset: { state: 'off' },
      effects: [
        { kind: 'blocks', when: 'on', text: 'Refuses writes that reach outside the project root.' },
        { kind: 'removes-protection', when: 'off', text: 'Writes can reach outside the project root.' },
      ],
    },
    {
      kind: 'option',
      name: 'policy:warn-package-manager',
      feature: 'tool-policies',
      title: 'Advise pnpm over npm',
      summary: 'Tell the agent to use pnpm when npm install runs in a project with pnpm-lock.yaml.',
      switch: { kind: 'command', adapter: 'policy', item: 'warn-package-manager' },
      whenUnset: { state: 'off' },
      effects: [],
    },
    // Values the user types.
    { kind: 'value', name: 'OMC_TELEMETRY_URL', feature: 'telemetry' },
    { kind: 'value', name: 'omc-config:telemetry.endpoint', feature: 'telemetry' },
    { kind: 'value', name: 'omc-jsonc:autopilot.workflows', feature: 'autopilot-workflows' },
    { kind: 'value', name: 'omc-jsonc:guards.sentinel.readiness.max_timeout_rate', feature: 'guards-sentinel' },
    { kind: 'value', name: 'omc-jsonc:guards.sentinel.readiness.max_warn_plus_fail_rate', feature: 'guards-sentinel' },
    { kind: 'value', name: 'omc-jsonc:guards.sentinel.readiness.min_pass_rate', feature: 'guards-sentinel' },
    { kind: 'value', name: 'omc-jsonc:guards.sentinel.readiness.min_reason_coverage_rate', feature: 'guards-sentinel' },
    { kind: 'value', name: 'omc-jsonc:routing.tierModels.HIGH', feature: 'team-routing' },
    { kind: 'value', name: 'omc-jsonc:routing.tierModels.LOW', feature: 'team-routing' },
    { kind: 'value', name: 'omc-jsonc:routing.tierModels.MEDIUM', feature: 'team-routing' },
    { kind: 'value', name: 'omc-jsonc:verifyPr.assetsRepo', feature: 'enable-verify-pr' },
  ],
  internal: [
    { name: 'OMC_CLAUDE_CONFIG_DIR', reason: 'The account launcher sets it per account; the user does not choose it by hand.' },
    {
      name: 'OMC_AUTOPILOT_NEEDS_FIX_FAILS',
      reason: 'Read in countsAgainstRound (src/hooks/autopilot/validation.ts), which only recordValidationVerdict and shouldRetryValidation call; no installed hook calls them. The autopilot skill (skills/autopilot/SKILL.md, Config keys) is an instruction for the model with the same rule for Phase 4.',
    },
    {
      name: 'OMC_DELEGATION_ROUTING_DEFAULT_PROVIDER',
      reason: 'Only the deprecation warning reads delegationRouting.defaultProvider; Codex and Gemini routes fall back to Claude Task.',
    },
    {
      name: 'OMC_DELEGATION_ROUTING_ENABLED',
      reason: 'The loader stores it in delegationRouting.enabled, and no code reads that field.',
    },
    {
      name: 'OMC_PROMPT_PREREQUISITES_SKIP_FENCES',
      reason: 'Read only on the prompt prerequisite path of src/hooks/bridge.ts, which no installed hook runs.',
    },
    {
      name: 'OMC_PROMPT_PREREQUISITES_SLASH_COMMANDS',
      reason: 'Read only on the prompt prerequisite path of src/hooks/bridge.ts, which no installed hook runs.',
    },
    {
      name: 'OMC_ROUTING_DEFAULT_TIER',
      reason: 'The loader stores it in routing.defaultTier, and no code reads that field.',
    },
    {
      name: 'OMC_ROUTING_ENABLED',
      reason: 'The loader copies it into routing.enabled, and no code reads that field.',
    },
    {
      name: 'omc-config:silentAutoUpdate',
      reason: 'Read only by initSilentAutoUpdate from the session start of src/hooks/bridge.ts, which no installed hook runs; session-start.mjs warns it does nothing in plugin mode.',
    },
    {
      name: 'omc-jsonc:autopilot.execution',
      reason: 'Read by skills/autopilot/SKILL.md (Config keys), an instruction for the model: team runs Phase 2 through the team runtime. Also read by src/hooks/autopilot/adapters/execution-adapter.ts on the pipeline path, which only src/hooks/bridge.ts reaches; no installed hook runs bridge for it.',
    },
    {
      name: 'omc-jsonc:autopilot.maxIterations',
      reason: 'Read by skills/autopilot/SKILL.md (Config keys), an instruction for the model. initAutopilot (src/hooks/autopilot/state.ts) stores it as max_iterations, and src/hooks/autopilot/enforcement.ts stops the run there; both are on the pipeline path, which only src/hooks/bridge.ts reaches. scripts/persistent-mode.mjs applies max_iterations to ralph only.',
    },
    {
      name: 'omc-jsonc:autopilot.maxQaCycles',
      reason: 'Read by skills/autopilot/SKILL.md (Config keys), an instruction for the model: the cap on Phase 3 cycles. No TypeScript reads it.',
    },
    {
      name: 'omc-jsonc:autopilot.maxValidationRounds',
      reason: 'Read by skills/autopilot/SKILL.md (Config keys), an instruction for the model: the cap on Phase 4 re-validation rounds. No TypeScript reads it; shouldRetryValidation takes its own maxRounds argument.',
    },
    {
      name: 'omc-jsonc:autopilot.pauseAfterExpansion',
      reason: 'Read by skills/autopilot/SKILL.md (Config keys), an instruction for the model: the run stops after Expansion and asks the user to confirm. No TypeScript reads it.',
    },
    {
      name: 'omc-jsonc:autopilot.pauseAfterPlanning',
      reason: 'Read by skills/autopilot/SKILL.md (Config keys), an instruction for the model: the run stops after Planning and asks the user to confirm. No TypeScript reads it.',
    },
    {
      name: 'omc-jsonc:autopilot.planning',
      reason: 'Read by skills/autopilot/SKILL.md (Config keys), an instruction for the model: ralplan replaces Phases 0 and 1. Also read by src/hooks/autopilot/adapters/ralplan-adapter.ts on the pipeline path, which only src/hooks/bridge.ts reaches.',
    },
    {
      name: 'omc-jsonc:autopilot.qa',
      reason: 'Read by skills/autopilot/SKILL.md (Config keys), an instruction for the model: qa false skips Phase 3. Also read by src/hooks/autopilot/adapters/qa-adapter.ts on the pipeline path, which only src/hooks/bridge.ts reaches.',
    },
    {
      name: 'omc-jsonc:autopilot.skipQa',
      reason: 'Read by skills/autopilot/SKILL.md (Config keys), an instruction for the model: true skips Phase 3. No TypeScript reads it.',
    },
    {
      name: 'omc-jsonc:autopilot.skipValidation',
      reason: 'Read by skills/autopilot/SKILL.md (Config keys), an instruction for the model: true skips Phase 4. No TypeScript reads it.',
    },
    {
      name: 'omc-jsonc:autopilot.team.agentTypes',
      reason: 'Read by skills/autopilot/SKILL.md (Config keys), an instruction for the model: the preferred CLI worker types when execution is team. Also read by src/hooks/autopilot/adapters/execution-adapter.ts on the pipeline path, which only src/hooks/bridge.ts reaches.',
    },
    {
      name: 'omc-jsonc:autopilot.verification.engine',
      reason: 'Read by skills/autopilot/SKILL.md (Config keys), an instruction for the model: the skill names ralph as the only engine. No TypeScript reads it; the verification stage is always ralph.',
    },
    {
      name: 'omc-jsonc:autopilot.verification.maxIterations',
      reason: 'Read by skills/autopilot/SKILL.md (Config keys), an instruction for the model: the cap on the Ralph verification loop. Also read by src/hooks/autopilot/adapters/ralph-adapter.ts on the pipeline path, which only src/hooks/bridge.ts reaches.',
    },
    {
      name: 'omc-jsonc:delegationRouting.defaultProvider',
      reason: 'Only the deprecation warning reads it; Codex and Gemini routes fall back to Claude Task.',
    },
    {
      name: 'omc-jsonc:delegationRouting.enabled',
      reason: 'No code reads delegationRouting.enabled; the loader only stores it.',
    },
    {
      name: 'omc-jsonc:delegationRouting.roles',
      reason: 'Only the deprecation warning reads it; Codex and Gemini routes fall back to Claude Task.',
    },
    {
      name: 'omc-jsonc:guards.factcheck.enabled',
      reason: 'Read by skills/ralph/SKILL.md (Step 7.7), an instruction for the model: when true, the model writes the claims file and runs omc factcheck --claims before closeout. No TypeScript reads it.',
    },
    {
      name: 'omc-jsonc:guards.factcheck.enforce_cwd_parity_in_quick',
      reason: 'Read by checkCwdParity (src/hooks/factcheck/checks.ts) through runChecks, which omc factcheck --claims runs. In quick mode the claimed cwd is checked only when this is true and warn_on_cwd_mismatch is also true.',
    },
    {
      name: 'omc-jsonc:guards.factcheck.forbidden_path_prefixes',
      reason: 'Read by checkPaths (src/hooks/factcheck/checks.ts) through runChecks, which omc factcheck --claims runs. A claimed path under one of these prefixes is a mismatch.',
    },
    {
      name: 'omc-jsonc:guards.factcheck.forbidden_path_substrings',
      reason: 'Read by checkPaths (src/hooks/factcheck/checks.ts) through runChecks, which omc factcheck --claims runs. A claimed path that contains one of these substrings is a mismatch.',
    },
    {
      name: 'omc-jsonc:guards.factcheck.mode',
      reason: 'Read by runFactcheck (src/hooks/factcheck/index.ts) when the caller passes no mode. omc factcheck --claims and the sentinel gate (src/team/sentinel-gate.ts) pass none, so this sets the check mode: strict, declared, manual or quick.',
    },
    {
      name: 'omc-jsonc:guards.factcheck.readonly_command_prefixes',
      reason: 'Read by checkCommands (src/hooks/factcheck/checks.ts) through runChecks, which omc factcheck --claims runs. A claimed command that is not a readonly pipeline of these prefixes is a mismatch.',
    },
    {
      name: 'omc-jsonc:guards.factcheck.strict_project_patterns',
      reason: 'Read only by shouldUseStrictMode (src/hooks/factcheck/config.ts), which no production code calls; the key changes nothing.',
    },
    {
      name: 'omc-jsonc:guards.factcheck.warn_on_cwd_mismatch',
      reason: 'Read by checkCwdParity (src/hooks/factcheck/checks.ts) through runChecks, which omc factcheck --claims runs. A claimed cwd that differs from the runtime cwd is reported.',
    },
    {
      name: 'omc-jsonc:guards.factcheck.warn_on_unverified_gates',
      reason: 'Read by runChecks (src/hooks/factcheck/index.ts) in declared and manual modes: a claimed gate that is false is a WARN when this is true and the claims list source files. Strict mode fails on any false gate regardless.',
    },
    {
      name: 'omc-jsonc:guards.factcheck.warn_on_unverified_gates_when_no_source_files',
      reason: 'Read by runChecks (src/hooks/factcheck/index.ts) with warn_on_unverified_gates: the WARN for a false gate also applies when the claims list no source files and this is true.',
    },
    {
      name: 'omc-jsonc:promptPrerequisites.blockingTools',
      reason: 'Read only on the prompt prerequisite path of src/hooks/bridge.ts, which no installed hook runs.',
    },
    {
      name: 'omc-jsonc:promptPrerequisites.enabled',
      reason: 'Read only on the prompt prerequisite path of src/hooks/bridge.ts, which no installed hook runs.',
    },
    {
      name: 'omc-jsonc:promptPrerequisites.executionKeywords',
      reason: 'Read only on the prompt prerequisite path of src/hooks/bridge.ts, which no installed hook runs.',
    },
    {
      name: 'omc-jsonc:promptPrerequisites.sectionNames.context',
      reason: 'Read only on the prompt prerequisite path of src/hooks/bridge.ts, which no installed hook runs.',
    },
    {
      name: 'omc-jsonc:promptPrerequisites.sectionNames.memory',
      reason: 'Read only on the prompt prerequisite path of src/hooks/bridge.ts, which no installed hook runs.',
    },
    {
      name: 'omc-jsonc:promptPrerequisites.sectionNames.skills',
      reason: 'Read only on the prompt prerequisite path of src/hooks/bridge.ts, which no installed hook runs.',
    },
    {
      name: 'omc-jsonc:promptPrerequisites.sectionNames.verifyFirst',
      reason: 'Read only on the prompt prerequisite path of src/hooks/bridge.ts, which no installed hook runs.',
    },
    {
      name: 'omc-jsonc:routing.agentOverrides',
      reason: 'No code reads routing.agentOverrides; only the loader sets its defaults.',
    },
    {
      name: 'omc-jsonc:routing.defaultTier',
      reason: 'No code reads routing.defaultTier; only the loader fills it from OMC_ROUTING_DEFAULT_TIER.',
    },
    {
      name: 'omc-jsonc:routing.enabled',
      reason: 'No code reads routing.enabled; only the loader fills it from OMC_ROUTING_ENABLED.',
    },
    {
      name: 'omc-jsonc:routing.escalationEnabled',
      reason: 'No code reads routing.escalationEnabled; the loader fills it from OMC_ESCALATION_ENABLED only.',
    },
    {
      name: 'omc-jsonc:routing.escalationKeywords',
      reason: 'No code reads routing.escalationKeywords; only the loader sets its defaults.',
    },
    {
      name: 'omc-jsonc:routing.maxEscalations',
      reason: 'No code reads routing.maxEscalations; only the loader sets its default.',
    },
    {
      name: 'omc-jsonc:routing.modelAliases.fable',
      reason: 'Read by resolveConfiguredModelAlias (scripts/lib/agent-model-config.mjs) through resolveGroupAliasModel in scripts/pre-tool-enforcer.mjs (PreToolUse). Without routing.forceInherit, an agent call with no model whose definition is fable gets this alias. Sources in order: OMC_MODEL_ALIAS_FABLE, the project file, the user file; values are haiku, sonnet, opus, fable or inherit.',
    },
    {
      name: 'omc-jsonc:routing.modelAliases.haiku',
      reason: 'Read by resolveConfiguredModelAlias (scripts/lib/agent-model-config.mjs) through resolveGroupAliasModel in scripts/pre-tool-enforcer.mjs (PreToolUse). Without routing.forceInherit, an agent call with no model whose definition is haiku gets this alias. Sources in order: OMC_MODEL_ALIAS_HAIKU, the project file, the user file; values are haiku, sonnet, opus, fable or inherit.',
    },
    {
      name: 'omc-jsonc:routing.modelAliases.opus',
      reason: 'Read by resolveConfiguredModelAlias (scripts/lib/agent-model-config.mjs) through resolveGroupAliasModel in scripts/pre-tool-enforcer.mjs (PreToolUse). Without routing.forceInherit, an agent call with no model whose definition is opus gets this alias. Sources in order: OMC_MODEL_ALIAS_OPUS, the project file, the user file; values are haiku, sonnet, opus, fable or inherit.',
    },
    {
      name: 'omc-jsonc:routing.modelAliases.sonnet',
      reason: 'Read by resolveConfiguredModelAlias (scripts/lib/agent-model-config.mjs) through resolveGroupAliasModel in scripts/pre-tool-enforcer.mjs (PreToolUse). Without routing.forceInherit, an agent call with no model whose definition is sonnet gets this alias. Sources in order: OMC_MODEL_ALIAS_SONNET, the project file, the user file; values are haiku, sonnet, opus, fable or inherit.',
    },
    {
      name: 'omc-jsonc:routing.simplificationKeywords',
      reason: 'No code reads routing.simplificationKeywords; only the loader sets its defaults.',
    },
    {
      name: 'omc-jsonc:security.disableAutoUpdate',
      reason: 'Read by isAutoUpdateDisabled (src/lib/security-config.ts), which only isSilentAutoUpdateEnabled calls. That runs only from initSilentAutoUpdate in the session start of src/hooks/bridge.ts, which no installed hook runs, so it has no effect in plugin mode.',
    },
    {
      name: 'omc-jsonc:security.disableProjectSkills',
      reason: 'Read by getSecurityConfig (src/lib/security-config.ts) through trustProjectSkills and projectSkillsDisabledBySecurity (src/hooks/learner/constants.ts). Set, the skill injector loads user skills only (matchSkillsForInjection in src/hooks/learner/bridge.ts), project skill MCP servers are refused (src/mcp/skill-mcp.ts), and the skill list tools skip project skills (src/tools/skills-tools.ts).',
    },
    {
      name: 'omc-jsonc:startupCodebaseMap.enabled',
      reason: 'Read only by buildAgentsOverlay, which only the session start of src/hooks/bridge.ts calls.',
    },
    {
      name: 'omc-jsonc:startupCodebaseMap.maxDepth',
      reason: 'Read only by buildAgentsOverlay, which only the session start of src/hooks/bridge.ts calls.',
    },
    {
      name: 'omc-jsonc:startupCodebaseMap.maxFiles',
      reason: 'Read only by buildAgentsOverlay, which only the session start of src/hooks/bridge.ts calls.',
    },
    {
      name: 'omc-jsonc:startupCodebaseMap.skipSymlinks',
      reason: 'Read only by buildAgentsOverlay, which only the session start of src/hooks/bridge.ts calls.',
    },
    {
      name: 'omc-jsonc:taskSizeDetection.enabled',
      reason: 'Read only on the keyword path of src/hooks/bridge.ts, which no installed hook runs; scripts/keyword-detector.mjs does not read it.',
    },
    {
      name: 'omc-jsonc:taskSizeDetection.largeWordLimit',
      reason: 'Read only on the keyword path of src/hooks/bridge.ts, which no installed hook runs; scripts/keyword-detector.mjs does not read it.',
    },
    {
      name: 'omc-jsonc:taskSizeDetection.smallWordLimit',
      reason: 'Read only on the keyword path of src/hooks/bridge.ts, which no installed hook runs; scripts/keyword-detector.mjs does not read it.',
    },
    {
      name: 'omc-jsonc:taskSizeDetection.suppressHeavyModesForSmallTasks',
      reason: 'Read only on the keyword path of src/hooks/bridge.ts, which no installed hook runs; scripts/keyword-detector.mjs does not read it.',
    },
  ],
};

export default file;
