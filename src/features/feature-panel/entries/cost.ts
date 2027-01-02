/**
 * Cost and context: the budget, the forecast, the output and context shortening, the quota waits and the five-hour guard.
 * Names that the scan assigns to this file but that belong to another function are settings of that function (`feature`
 * is its id), or features of their own when no other function owns them.
 */

import type { GroupFile } from '../types.js';

const file: GroupFile = {
  features: [
    {
      id: 'budget-enforce',
      group: 'cost',
      title: 'Stop a run at its budget',
      summary: 'When an unattended run reaches your limit in dollars or tokens, refuse further work.',
      switch: {
        kind: 'env',
        env: 'OMC_BUDGET_ENFORCE',
        on: 'hard',
        off: 'off',
        modes: [
          { value: 'hard', label: 'deny tool calls at 100% of the run budget' },
          { value: 'active', label: 'the Stop hook warns at 90% and blocks stops at 100% of OMC_RUN_BUDGET_TOKENS' },
          { value: 'shadow', label: 'logs only' },
        ],
      },
      whenUnset: { state: 'depends', note: 'Does nothing without a run budget. With a budget from the environment it only logs; a run limit file makes it hard.' },
      effects: [
        {
          kind: 'blocks',
          when: 'on',
          mode: 'hard',
          text: 'At 100% of the run budget, tool calls are denied except reads, the budget report and stopping the run.',
        },
        {
          kind: 'blocks',
          when: 'on',
          mode: 'hard',
          text: 'With OMC_BUDGET_ENFORCE=hard in the shell, omc ralph afk refuses to start unless OMC_AFK_INCLUDE_USER_SETTINGS=1.',
        },
        {
          kind: 'blocks',
          when: 'on',
          mode: 'active',
          text: 'Only the Stop is held. Active counts only OMC_RUN_BUDGET_TOKENS, at 100% of it: no tool call is denied, and omc budget usd and OMC_RUN_BUDGET_USD are not enforced.',
        },
        {
          kind: 'removes-protection',
          when: 'off',
          text: 'The run cost limit is not enforced, so tool calls continue past the budget.',
        },
        {
          kind: 'writes-files',
          when: 'on',
          text: 'Writes budget judgments to the enforcement log and each session tool activity to the OMC state directory.',
        },
      ],
      surface: 'session',
      appliesNow: true,
      needs: [
        // Active counts only OMC_RUN_BUDGET_TOKENS (scripts/budget-guard.mjs), so only that variable meets the need there.
        { kind: 'env', anyOf: ['OMC_RUN_BUDGET_TOKENS'], when: { env: 'OMC_BUDGET_ENFORCE', value: 'active' } },
        // The USD limit blocks only in hard, so the need is checked there. Off and shadow do not block. A run limit file with the variable unset also means hard; that case is not checked here.
        {
          kind: 'any',
          of: [
            { kind: 'command', run: 'omc budget usd <amount>' },
            { kind: 'env', anyOf: ['OMC_RUN_BUDGET_USD', 'OMC_RUN_BUDGET_TOKENS'] },
          ],
          when: { env: 'OMC_BUDGET_ENFORCE', value: 'hard' },
        },
      ],
      docs: 'docs/HOOKS.md',
    },
    {
      id: 'cost-forecast',
      group: 'cost',
      title: 'Cost forecast for the task list',
      summary: 'Show in the status line what the current task list will probably cost when it is done.',
      switch: { kind: 'env', env: 'OMC_COST_FORECAST', on: '1', off: '0' },
      whenUnset: { state: 'depends', note: 'Off unless showCostForecast is true in the HUD elements.' },
      effects: [
        {
          kind: 'writes-files',
          when: 'on',
          text: 'Keeps a forecast state file per session in the OMC state directory, rewritten when it changes.',
        },
      ],
      surface: 'session',
      appliesNow: true,
      needs: [{ kind: 'feature', anyOf: ['hud'] }],
      docs: 'docs/REFERENCE.md',
    },
    {
      id: 'model-cost',
      group: 'cost',
      title: 'Cost per model from CodexBar',
      summary: 'Print what one model has cost, or each with --mode all, from the report of the separate CodexBar program.',
      switch: { kind: 'env', env: 'OMC_MODEL_COST', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'runs-program',
          when: 'on',
          text: 'Runs the codexbar program on each omc model-cost call to read its cost report.',
        },
      ],
      surface: 'cli',
      needs: [{ kind: 'program', anyOf: ['codexbar'] }],
      docs: 'docs/REFERENCE.md',
    },
    {
      id: 'usage-report',
      group: 'cost',
      title: 'Token use and cost by day and project',
      summary: 'Add omc usage: tokens and list-price cost from your Claude Code and Codex sessions, grouped as you choose.',
      switch: { kind: 'env', env: 'OMC_USAGE_REPORT', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'writes-files',
          when: 'on',
          text: 'Keeps copies of the usage rows it reads, one file per transcript, under the OMC state folder.',
        },
      ],
      surface: 'cli',
      needs: [],
      docs: 'docs/REFERENCE.md',
    },
    {
      id: 'compact-state',
      group: 'cost',
      title: 'Session journal for shortened chats',
      summary: 'Write down your prompts, edits, failed commands and tasks, and remind Claude after a long chat is shortened.',
      switch: { kind: 'env', env: 'OMC_COMPACT_STATE', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'writes-files',
          when: 'on',
          text: 'Writes your prompts, edited file paths, failed commands with their errors, open tasks and git commands to a session journal in the OMC state directory.',
        },
      ],
      surface: 'session',
      needs: [],
      docs: 'docs/HOOKS.md',
    },
    {
      id: 'precompact-modes',
      group: 'cost',
      title: 'Plan stage after a chat is shortened',
      summary: 'After a long chat is shortened, tell Claude which ralplan stage or ultragoal story it was working on.',
      switch: { kind: 'env', env: 'OMC_PRECOMPACT_MODES', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [],
      surface: 'session',
      needs: [],
      docs: 'docs/REFERENCE.md',
    },
    {
      id: 'compress-output',
      group: 'cost',
      title: 'Shorten long command output',
      summary: 'Give Claude a shorter version of long output from tests, builds, git and other known commands.',
      switch: {
        kind: 'env',
        env: 'OMC_COMPRESS_OUTPUT',
        on: '1',
        off: '0',
        modes: [
          { value: '1', label: 'cut the output of every known command' },
          { value: 'shadow', label: 'shadow' },
        ],
      },
      whenUnset: { state: 'depends', note: 'Unset cuts go test output, your trusted rules\' matches and any OMC_COMPRESS_TOOLS tool; 1 runs every filter.' },
      effects: [
        {
          kind: 'less-context',
          when: 'on',
          text: 'Outside shadow mode, the model reads a cut version of long output from known Bash commands; the rest is kept on disk.',
        },
        {
          kind: 'writes-files',
          when: 'on',
          text: 'The full output is saved to the OMC state directory, and the marker in the cut text names its path.',
        },
      ],
      surface: 'session',
      needs: [],
      docs: 'docs/HOOKS.md',
    },
    {
      id: 'compress-pointers',
      group: 'cost',
      title: 'List saved outputs after compaction',
      summary: 'After Claude\'s history is shortened, remind it which saved outputs it can still open.',
      switch: { kind: 'env', env: 'OMC_COMPRESS_POINTERS', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [],
      surface: 'session',
      needs: [
        { kind: 'feature', anyOf: ['output-index'] },
      ],
      docs: 'docs/HOOKS.md',
    },
    {
      id: 'pressure-output',
      group: 'cost',
      title: 'Cut output when space runs out',
      summary: 'Cut long command output to the space left when the conversation is nearly full.',
      switch: { kind: 'env', env: 'OMC_PRESSURE_OUTPUT', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'less-context',
          when: 'on',
          text: 'The model reads a cut version of a Bash result when the window is nearly full; the rest is kept on disk.',
        },
        {
          kind: 'writes-files',
          when: 'on',
          text: 'The full output of a cut result is saved to the OMC state directory.',
        },
      ],
      surface: 'session',
      needs: [
        { kind: 'env', anyOf: ['OMC_PRESSURE_WINDOW_TOKENS'] },
        { kind: 'feature', anyOf: ['hud'] },
      ],
      docs: 'docs/HOOKS.md',
    },
    {
      id: 'grouped-output',
      group: 'cost',
      title: 'Group search results by file',
      summary: 'Write each file name once in structure search and language server results, not with every match.',
      switch: { kind: 'env', env: 'OMC_GROUPED_OUTPUT', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'less-context',
          when: 'on',
          text: 'The model reads search, replace and LSP results with one heading per file, not a full path on each line.',
        },
      ],
      surface: 'session',
      needs: [],
      docs: 'docs/TOOLS.md',
    },
    {
      id: 'mcp-payload-filter',
      group: 'cost',
      title: 'Hide chosen words in MCP replies',
      summary: 'Replace words from your list with a code before Claude reads them in an MCP reply.',
      switch: { kind: 'env', env: 'OMC_MCP_PAYLOAD_FILTER', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'less-context',
          when: 'on',
          text: 'The model reads encoded tokens in place of the terms in mcp-payload-filter.json in the OMC config folder, in MCP server replies; requests are decoded; with no terms there, traffic is forwarded unchanged.',
        },
      ],
      surface: 'cli',
      needs: [
        { kind: 'command', run: 'omc mcp-filter -- <server command>' },
      ],
      docs: 'docs/REFERENCE.md',
    },
    {
      id: 'rtk',
      group: 'cost',
      title: 'Run commands through rtk',
      summary: 'Pass Claude\'s commands through the separate rtk program, which shortens their output.',
      switch: { kind: 'env', env: 'OMC_RTK', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'removes-protection',
          when: 'on',
          text: 'An rtk that does not read RTK_REWRITE_HOST may rewrite a command that your ask rule covers, so Claude Code does not prompt for it.',
        },
        {
          kind: 'less-context',
          when: 'on',
          text: 'The model reads the output of the rewritten command, which rtk shortens.',
        },
      ],
      surface: 'session',
      needs: [{ kind: 'program', anyOf: ['rtk'], minVersion: '0.25.0' }],
      docs: 'docs/HOOKS.md',
    },
    {
      id: 'rtk-check',
      group: 'cost',
      title: 'Preview what rtk would change',
      summary: 'Show in a terminal how rtk would rewrite a command, without running that command.',
      switch: { kind: 'env', env: 'OMC_RTK_CHECK', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'writes-files',
          when: 'on',
          text: 'rtk rewrite may record a tee-read entry, as the rtk-check command says.',
        },
        {
          kind: 'runs-program',
          when: 'on',
          text: 'Runs the rtk program on each omc rtk-check call to show how it would rewrite a command.',
        },
      ],
      surface: 'cli',
      needs: [{ kind: 'program', anyOf: ['rtk'] }],
      docs: 'docs/REFERENCE.md',
    },
    {
      id: 'headroom',
      group: 'cost',
      title: 'Route API calls through Headroom',
      summary: 'Start Claude Code sessions behind Headroom, a separate proxy program on your computer.',
      switch: { kind: 'env', env: 'OMC_HEADROOM', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'runs-program',
          when: 'on',
          text: 'omc headroom start runs the proxy on 127.0.0.1; omc --headroom routes this session API calls through it.',
        },
        {
          kind: 'writes-files',
          when: 'on',
          text: 'Writes the proxy pid and port to proxy.json in the OMC state directory.',
        },
        {
          kind: 'blocks',
          when: 'on',
          text: 'Remote Control is unavailable in a session that goes through the proxy.',
        },
      ],
      surface: 'cli',
      needs: [
        { kind: 'program', anyOf: ['headroom'] },
        { kind: 'env', anyOf: ['ANTHROPIC_API_KEY'] },
        { kind: 'command', run: 'omc headroom start' },
      ],
      docs: 'docs/REFERENCE.md',
    },
    {
      id: 'context-delta',
      group: 'cost',
      title: 'Shorter reminders in long runs',
      summary: 'In ralph and autopilot --workflow runs, send a repeated instruction as a short note with its file path.',
      switch: { kind: 'env', env: 'OMC_CONTEXT_DELTA', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'less-context',
          when: 'on',
          text: 'When the ralph exit sentence or a workflow stage prompt repeats unchanged, the model reads a reminder with the path of the full text.',
        },
        {
          kind: 'writes-files',
          when: 'on',
          text: 'Keeps the stop text already sent, per session, in the OMC state directory.',
        },
      ],
      surface: 'session',
      needs: [],
      docs: 'docs/HOOKS.md',
    },
    {
      id: 'time-envelope',
      group: 'cost',
      title: 'Tell Claude the time',
      summary: 'Add the current time and the time since your last message to each message you send.',
      switch: { kind: 'env', env: 'OMC_TIME_ENVELOPE', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'writes-files',
          when: 'on',
          text: 'Keeps the time of the last prompt per session in the OMC state directory.',
        },
      ],
      surface: 'session',
      needs: [],
      docs: 'docs/HOOKS.md',
    },
    {
      id: 'toolprune',
      group: 'cost',
      title: 'Remove tools the project does not use',
      summary: 'Hide a few rarely needed tools from Claude when no recent session of the project used them.',
      switch: {
        kind: 'env',
        env: 'OMC_TOOLPRUNE',
        on: 'apply',
        off: 'off',
        modes: [
          { value: 'apply', label: 'write deny rules at session start' },
          { value: 'propose', label: 'propose only' },
        ],
      },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'writes-files',
          when: 'on',
          mode: 'apply',
          text: 'In apply mode, the deny rules are written to .claude/settings.local.json at session start.',
        },
        {
          kind: 'blocks',
          when: 'on',
          mode: 'apply',
          text: 'The denied tools cannot be called and are removed from the model context.',
        },
      ],
      surface: 'both',
      needs: [],
      docs: 'docs/HOOKS.md',
    },
    {
      id: 'panel-quota-wait',
      group: 'cost',
      title: 'Wait for quota in team workers',
      summary: 'Type continue to stopped workers once quota resets. Set OMC_PANEL_QUOTA_* in the shell that starts omc wait.',
      switch: { kind: 'env', env: 'OMC_PANEL_QUOTA_WAIT', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'sends-data',
          when: 'on',
          text: 'Each pass sends the key from OMC_PANEL_QUOTA_KEY_FILE to the quota URL as a bearer token.',
        },
        {
          kind: 'writes-files',
          when: 'on',
          text: 'Writes the wait state file and, when OMC_PANEL_QUOTA_JOURNAL is set, a journal of decisions.',
        },
        {
          kind: 'blocks',
          when: 'on',
          text: 'A team pane waits until its quota resets before the continue key is sent.',
        },
        {
          kind: 'costs-money',
          when: 'on',
          text: 'Each pane resumed after a reset spends its provider quota again.',
        },
      ],
      surface: 'cli',
      needs: [
        { kind: 'env', anyOf: ['OMC_PANEL_QUOTA_READ_URL'] },
        { kind: 'env', anyOf: ['OMC_PANEL_QUOTA_KEY_FILE'] },
        { kind: 'env', anyOf: ['OMC_PANEL_QUOTA_WAIT_CODES'] },
        { kind: 'program', anyOf: ['tmux'] },
        { kind: 'command', run: 'omc wait start' },
      ],
      docs: 'docs/HOOKS.md',
    },
    {
      id: 'quota-horizon',
      group: 'cost',
      title: 'Focus reminder near the usage limit',
      summary: 'When little usage is left, tell Claude to keep to the main goal and start nothing new.',
      switch: { kind: 'env', env: 'OMC_QUOTA_HORIZON', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'writes-files',
          when: 'on',
          text: 'Writes the time of the last packet sent, per session, in the OMC state directory.',
        },
        {
          kind: 'writes-files',
          when: 'on',
          text: 'Writes horizon-recovery.json in the ultragoal folder when a goal start is refused as stale.',
        },
        {
          kind: 'blocks',
          when: 'on',
          text: 'With --basis, omc ultragoal start-next refuses a goal whose basis is not the current one.',
        },
      ],
      surface: 'session',
      // scripts/lib/quota-horizon.mjs reads the usage snapshot that the HUD or omc wait keeps fresh.
      needs: [{ kind: 'feature', anyOf: ['hud', 'wait'] }],
      docs: 'docs/HOOKS.md',
    },
    {
      id: 'five-hour-guard',
      group: 'cost',
      title: 'Pause sessions before the 5-hour limit',
      summary: 'Shortly before the five-hour limit, make sessions wait until it resets. You set it up by hand.',
      switch: {
        kind: 'manual',
        howTo: 'Nothing is registered by default. Follow tools/five-hour-guard/README.md (not in the npm package): add the hook with five-hour-guard-settings.py add, then start five-hour-guard.py. This panel shows it as off either way.',
      },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'blocks',
          when: 'on',
          text: 'Tool calls of every session that loads the hook wait until the five-hour window resets.',
        },
        {
          kind: 'writes-files',
          when: 'on',
          text: 'The guard writes a pause file when the threshold is reached.',
        },
        {
          kind: 'runs-program',
          when: 'on',
          text: 'Runs a background guard process that you start yourself; it reads OMC usage data.',
        },
      ],
      surface: 'session',
      needs: [
        { kind: 'program', anyOf: ['python3'] },
        { kind: 'feature', anyOf: ['hud', 'wait'] },
      ],
      docs: 'docs/HOOKS.md#five-hour-limit-guard-opt-in-not-part-of-the-plugin-hook-set',
    },
    {
      id: 'context-dedup',
      group: 'cost',
      title: 'Do not repeat the same instructions',
      summary: 'Skip OMC text for a prompt or rule when the same text is already in the conversation.',
      switch: { kind: 'env', env: 'OMC_CONTEXT_DEDUP', on: '1', off: '0', onAlso: ['true'] },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'less-context',
          when: 'on',
          text: 'Hook text that the transcript already holds is not added to the context again.',
        },
      ],
      surface: 'session',
      needs: [],
      docs: 'docs/HOOKS.md',
    },
    {
      id: 'context-text-sanitize',
      group: 'cost',
      title: 'Clean up text that OMC adds',
      summary: 'Remove hidden characters from text OMC takes from files, and cut very long texts.',
      switch: { kind: 'env', env: 'OMC_CONTEXT_TEXT_SANITIZE', on: '1', off: '0', onAlso: ['true'] },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'less-context',
          when: 'on',
          text: 'The model reads hook text without invisible and control characters, with envelope closing tags broken, and cut to 20000 characters per field.',
        },
      ],
      surface: 'session',
      needs: [],
      docs: 'docs/HOOKS.md',
    },
    {
      id: 'worker-binary-attest',
      group: 'teams',
      title: 'Check worker programs before start',
      summary: 'Refuse a team worker when another user of the computer could have changed its program.',
      switch: { kind: 'env', env: 'OMC_WORKER_BINARY_ATTEST', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'blocks',
          when: 'on',
          text: 'A worker whose binary fails attestation is not started.',
        },
      ],
      surface: 'cli',
      needs: [],
      docs: 'docs/PROVIDER-WORKERS.md',
    },
    {
      id: 'worker-descriptor-trust-check',
      group: 'teams',
      title: 'Refuse workers from temp folders',
      summary: 'Do not start a worker again when its saved start command points to a program in a temporary folder.',
      switch: { kind: 'env', env: 'OMC_WORKER_DESCRIPTOR_TRUST_CHECK', on: '1', off: '0' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'blocks',
          when: 'on',
          text: 'A saved worker launch whose binary is in /tmp, /var/tmp, /private/tmp, /private/var/tmp or /dev/shm is refused.',
        },
      ],
      surface: 'cli',
      needs: [],
      docs: 'docs/PROVIDER-WORKERS.md',
    },
  ],
  settings: [
    {
      kind: 'value',
      name: 'OMC_BUDGET_CEILING',
      feature: 'cost-forecast',
    },
    {
      kind: 'value',
      name: 'OMC_COST_THRESHOLD',
      feature: 'cost-forecast',
    },
    {
      kind: 'option',
      name: 'OMC_COMPRESS_STATS',
      feature: 'tools-compress',
      title: 'Savings counter for shortened text',
      summary: 'Let Claude tell you how much its tool for shortening text has saved.',
      switch: { kind: 'env', env: 'OMC_COMPRESS_STATS', on: '1', off: 'off', onAlso: ['0', 'true', 'on'] },
      whenUnset: { state: 'on' },
      effects: [],
    },
    {
      kind: 'value',
      name: 'OMC_COMPRESS_TOOLS',
      feature: 'compress-output',
    },
    {
      kind: 'value',
      name: 'OMC_PRESSURE_STATIC_CHARS',
      feature: 'pressure-output',
    },
    {
      kind: 'value',
      name: 'OMC_PRESSURE_WINDOW_TOKENS',
      feature: 'pressure-output',
    },
    {
      kind: 'option',
      name: 'OMC_HEADROOM_BEACON',
      feature: 'headroom',
      title: 'Leave Headroom\'s beacon on',
      summary: 'Start Headroom without switching off its beacon, a signal of its own that OMC does not check.',
      switch: { kind: 'env', env: 'OMC_HEADROOM_BEACON', on: 'on', off: 'off' },
      whenUnset: { state: 'off' },
      effects: [
        {
          kind: 'sends-data',
          when: 'on',
          text: 'The headroom proxy keeps its beacon on; the data it sends is not checked here.',
        },
      ],
    },
    {
      kind: 'value',
      name: 'OMC_HEADROOM_MODE',
      feature: 'headroom',
    },
    {
      kind: 'value',
      name: 'OMC_TOOLPRUNE_SESSIONS',
      feature: 'toolprune',
    },
    {
      kind: 'value',
      name: 'OMC_TOOLPRUNE_MIN_CALLS',
      feature: 'toolprune',
    },
    {
      kind: 'value',
      name: 'OMC_TOOLPRUNE_QUIET_MINUTES',
      feature: 'toolprune',
    },
    {
      kind: 'value',
      name: 'OMC_PANEL_QUOTA_READ_URL',
      feature: 'panel-quota-wait',
    },
    {
      kind: 'value',
      name: 'OMC_PANEL_QUOTA_KEY_FILE',
      feature: 'panel-quota-wait',
    },
    {
      kind: 'value',
      name: 'OMC_PANEL_QUOTA_STATE',
      feature: 'panel-quota-wait',
    },
    {
      kind: 'value',
      name: 'OMC_PANEL_QUOTA_JOURNAL',
      feature: 'panel-quota-wait',
    },
    {
      kind: 'value',
      name: 'OMC_PANEL_QUOTA_WAIT_MAX',
      feature: 'panel-quota-wait',
    },
    {
      kind: 'value',
      name: 'OMC_PANEL_QUOTA_WAIT_MARGIN_S',
      feature: 'panel-quota-wait',
    },
    {
      kind: 'value',
      name: 'OMC_PANEL_QUOTA_WAIT_CODES',
      feature: 'panel-quota-wait',
    },
    {
      kind: 'value',
      name: 'OMC_PANEL_QUOTA_END_CODES',
      feature: 'panel-quota-wait',
    },
    {
      kind: 'value',
      name: 'OMC_PANEL_QUOTA_PASS_LIMIT_S',
      feature: 'panel-quota-wait',
    },
    {
      kind: 'value',
      name: 'OMC_PANEL_QUOTA_WEEK_UNIT',
      feature: 'panel-quota-wait',
    },
    {
      kind: 'value',
      name: 'OMC_PANEL_SESSION_PREFIX',
      feature: 'panel-quota-wait',
    },
    {
      kind: 'value',
      name: 'OMC_PANEL_WRAPPER_OWNS_RE',
      feature: 'panel-quota-wait',
    },
    {
      kind: 'value',
      name: 'OMC_FIVE_HOUR_GUARD_CONFIG',
      feature: 'five-hour-guard',
    },
    {
      kind: 'value',
      name: 'OMC_MODEL_PROFILE',
      feature: 'agent-models',
    },
    {
      kind: 'value',
      name: 'OMC_MODEL_ALIAS_OPUS',
      feature: 'routing-force-inherit',
    },
    {
      kind: 'value',
      name: 'OMC_ZALO_PERSONAL_HOME_TYPE',
      feature: 'zalo-personal',
    },
    {
      kind: 'value',
      name: 'omc-jsonc:activeModelProfile',
      feature: 'agent-models',
    },
    {
      kind: 'value',
      name: 'omc-jsonc:modelProfiles',
      feature: 'agent-models',
    },
    {
      kind: 'value',
      name: 'omc-jsonc:agents.analyst.model',
      feature: 'agent-models',
    },
    {
      kind: 'value',
      name: 'omc-jsonc:agents.architect.model',
      feature: 'agent-models',
    },
    {
      kind: 'value',
      name: 'omc-jsonc:agents.codeReviewer.model',
      feature: 'agent-models',
    },
    {
      kind: 'value',
      name: 'omc-jsonc:agents.codeSimplifier.model',
      feature: 'agent-models',
    },
    {
      kind: 'value',
      name: 'omc-jsonc:agents.critic.model',
      feature: 'agent-models',
    },
    {
      kind: 'value',
      name: 'omc-jsonc:agents.debugger.model',
      feature: 'agent-models',
    },
    {
      kind: 'value',
      name: 'omc-jsonc:agents.designer.model',
      feature: 'agent-models',
    },
    {
      kind: 'value',
      name: 'omc-jsonc:agents.documentSpecialist.model',
      feature: 'agent-models',
    },
  ],
  internal: [
    {
      name: 'OMC_PRECOMPACT_PUBLISHER_IMPORT',
      reason:
        'Preloads a module into the precompact publisher process (a file: URL, read in publisherExecArgs); the restore tests set it.',
    },
    {
      name: 'OMC_WORKFLOW_TEST_FLOCK_AVAILABLE',
      reason:
        'Overrides the flock check of the workflow runtime (read in isWorkflowRuntimeSupported); the workflow tests set it.',
    },
    {
      name: 'OMC_WORKFLOW_REGISTRY',
      reason:
        'Read by isRegistryEnabled (src/workflow/registry.ts), which registryAliasLookup calls for the alias warning of scripts/keyword-detector.mjs. That hook loads the alias modules only when this or OMC_ALIAS_RESOLVER_ENABLED is 1, true, on or enabled, so with both unset it shows no warning; 0 or off turns the lookup off.',
    },
  ],
};

export default file;
