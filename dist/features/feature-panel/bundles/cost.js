export const bundles = [
    {
        id: 'short-output',
        title: 'Shorter command output',
        summary: 'Cut long command output for Claude and keep the originals so it can look up the missing part.',
        group: 'cost',
        core: [
            {
                feature: 'compress-output',
                mode: '1',
            },
            {
                feature: 'output-index',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'compress-pointers',
                without: 'After the chat is shortened, Claude gets no list of the outputs it can still open.',
            },
            {
                feature: 'tools-compress',
                without: 'Claude cannot shorten a long file or text on request.',
            },
            {
                feature: 'pressure-output',
                without: 'Output is not cut harder when the conversation is nearly full.',
                startsOff: 'It needs the OMC status line (HUD) and the size of your model\'s window.',
            },
            {
                feature: 'tools-sandbox-run',
                without: 'Claude has no separate tool for running short scripts.',
                startsOff: 'It runs code that can use your files and your network.',
            },
            {
                feature: 'stored-source',
                without: 'Short scripts cannot take a saved output as input.',
                startsOff: 'It works only together with Run short scripts outside the chat (tools-sandbox-run).',
            },
            {
                feature: 'rtk',
                without: 'Commands do not go through the rtk program, which shortens more output.',
                startsOff: 'Rewritten commands can run without the question your rules ask for; it also needs the rtk program.',
            },
            {
                feature: 'rtk-check',
                without: 'You cannot preview how rtk would change a command.',
                startsOff: 'It needs the rtk program.',
            },
            {
                feature: 'sparkshell',
                without: 'You cannot get a summary of a command\'s output written by a model.',
                startsOff: 'It sends the output to a paid model.',
            },
        ],
        uses: [],
        skills: [
            'compress-file',
        ],
    },
    {
        id: 'usage-limits',
        title: 'Status line with usage and limits',
        summary: 'See how much of your Claude limits and of the conversation space is used, below the prompt.',
        group: 'cost',
        starter: 7,
        core: [
            {
                feature: 'hud',
                onBecause: 'It asks Anthropic for your usage limits with your Claude login, so that it can show them.',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'cost-forecast',
                without: 'The status line does not estimate what the rest of the task list will cost.',
            },
            {
                feature: 'quota-horizon',
                without: 'Claude is not told to focus on the main goal when little usage is left.',
                onBecause: 'It only advises; one command is refused: starting a long-run goal from an outdated note.',
            },
            {
                feature: 'five-hour-guard',
                without: 'Sessions are not paused just before the five-hour limit.',
                startsOff: 'It holds tool calls, and you install and start its process yourself.',
            },
        ],
        uses: [],
        skills: [
            'hud',
        ],
    },
    {
        id: 'spending-limits',
        title: 'Budget stops for unattended runs',
        summary: 'Stop unattended runs at your budget. Set OMC_RUN_BUDGET_USD; omc ralph afk needs one more setting.',
        group: 'cost',
        core: [
            {
                feature: 'budget-enforce',
                mode: 'hard',
                onBecause: 'Refusing further tool calls is how the run stops at your budget.',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'spend-ceiling',
                without: 'New agents start no matter how much the project has spent in the last day or week.',
                startsOff: 'It refuses new agents and needs your limit in tokens; one in dollars also needs a price file.',
            },
        ],
        uses: [],
        skills: [],
    },
    {
        id: 'quiet-context',
        title: 'Less OMC text in the chat',
        summary: 'Send Claude fewer repeated OMC hints and reminders, so more room is left for your work.',
        group: 'cost',
        core: [],
        choices: [
            {
                id: 'what-to-trim',
                title: 'What to leave out',
                pick: 'all',
                of: [
                    {
                        feature: 'context-dedup',
                        without: 'A prompt that repeats, for example from /loop, brings the same OMC instructions every time.',
                        startsOff: 'If your Claude Code does not log added text, project rules repeat on every file read or edit.',
                    },
                    {
                        feature: 'context-delta',
                        without: 'Workflow stage texts and ralph\'s closing sentence are sent in full at every stop.',
                    },
                    {
                        feature: 'quiet-notes',
                        mode: '1',
                        without: 'Routine hints around tool calls stay in the conversation.',
                    },
                ],
            },
        ],
        addons: [
            {
                feature: 'context-text-sanitize',
                without: 'Hidden characters stay in OMC\'s added text, and very long texts are not cut.',
            },
            {
                feature: 'session-start-context',
                without: 'Nothing changes: the size limit at session start is always on and has no switch.',
            },
        ],
        uses: [],
        skills: [],
    },
];
export const standalone = [
    {
        feature: 'mcp-payload-filter',
        kind: 'SINGLE_TOOL',
        reason: 'Needs a word list, and each MCP server must be started through omc mcp-filter.',
    },
    {
        feature: 'headroom',
        kind: 'CONFLICT',
        reason: 'Only for sessions on an API key, and not together with the account pool or another provider.',
    },
    {
        feature: 'time-envelope',
        kind: 'GENERAL_RULE',
        reason: 'Adds one line to each message you send and works as soon as it is on.',
    },
    {
        feature: 'toolprune',
        kind: 'GENERAL_RULE',
        reason: 'Blocks tools you have not used lately; its rules stay after you turn it off.',
    },
    {
        feature: 'model-cost',
        kind: 'ONE_COMMAND',
        reason: 'One command that shows model costs from CodexBar, a separate program you install.',
    },
];
