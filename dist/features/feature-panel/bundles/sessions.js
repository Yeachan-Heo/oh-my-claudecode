export const bundles = [
    {
        id: 'after-compaction',
        title: 'Keep context after the chat is shortened',
        summary: 'Give Claude back your requests, edits and failed commands after a long chat is shortened.',
        group: 'sessions',
        starter: 5,
        core: [
            {
                feature: 'compact-state',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'precompact-modes',
                without: 'Claude is not told which ralplan stage or ultragoal story it was on.',
            },
            {
                feature: 'handoff',
                without: 'After /clear, Claude does not get the HANDOFF.md that you had it write.',
            },
        ],
        uses: [],
        skills: [
            'handoff',
            'ralplan',
            'ultragoal',
        ],
    },
    {
        id: 'session-trace',
        title: 'See what happened in a session',
        summary: 'Record tool calls and OMC\'s own scripts, and see them as a timeline before the session ends.',
        group: 'sessions',
        core: [
            {
                feature: 'trace-events',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'tool-error-trace',
                without: 'The timeline shows that a call failed, but not the kind of error or its message.',
            },
            {
                feature: 'session-replay-cycles',
                without: 'Agents that repeat in a loop are found only if the loop begins with the first agent.',
            },
        ],
        uses: [],
        skills: [
            'trace',
        ],
    },
    {
        id: 'past-sessions',
        title: 'Search earlier sessions',
        summary: 'Let Claude search earlier sessions of this project, and keep copies of the old ones.',
        group: 'sessions',
        core: [
            {
                feature: 'tools-mem',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'session-archive',
                without: 'No copy is kept to restore or continue a session that Claude Code deletes, by default after 30 days unused.',
            },
            {
                feature: 'session-resources',
                without: 'You cannot attach a recent session to a message with @.',
            },
            {
                feature: 'observations',
                without: 'Claude can search what was said, but gets no notes on what the tool calls did.',
                startsOff: 'A Claude model writes the notes: it uses your limit or credit and gets parts of tool results.',
            },
            {
                feature: 'read-gate-history',
                without: 'Claude does not see earlier notes about a file when it reads the file.',
                startsOff: 'It works only with Observations of tool calls, which also starts off.',
            },
            {
                feature: 'obs-remote',
                without: 'The short records of tool calls stay on this computer.',
                startsOff: 'It sends records to an address that you set, and needs Observations of tool calls.',
            },
            {
                feature: 'memory-remote-ingest',
                without: 'An outside memory service gets no copy of your tool calls.',
                startsOff: 'It sends the input and result of each successful tool call to an outside service and needs its key.',
            },
        ],
        uses: [],
        skills: [
            'mem-search',
            'knowledge-agent',
        ],
    },
    {
        id: 'sdk-sessions',
        title: 'Defaults for apps built on the OMC SDK',
        summary: 'Set what sessions made with createOmcSession() start with. All are on by default; Claude Code ignores them.',
        group: 'sessions',
        core: [],
        choices: [
            {
                id: 'sdk-defaults',
                title: 'What SDK sessions start with',
                pick: 'all',
                of: [
                    {
                        feature: 'sdk-project-context',
                        without: 'Claude does not get AGENTS.md and CLAUDE.md unless your program adds them.',
                    },
                    {
                        feature: 'sdk-ast-tools',
                        without: 'Each search or replacement by code structure needs approval by your program.',
                    },
                    {
                        feature: 'continuation-enforcement',
                        without: 'No rule tells Claude to finish all open tasks before it stops.',
                    },
                    {
                        feature: 'context7',
                        without: 'Claude cannot look up library documentation through Context7.',
                        onBecause: 'It is on by default. Only library names and questions go to Context7.',
                    },
                ],
            },
        ],
        addons: [
            {
                feature: 'exa',
                without: 'Claude has only its built-in web search.',
                startsOff: 'This bundle does not turn it back on: it needs an Exa key, and searches may cost money.',
            },
            {
                feature: 'allow-edit',
                without: 'Your program must approve edits outside the working directory; others still pass.',
                startsOff: 'If you turned it off, it stays off: it lets Claude change files without asking.',
            },
            {
                feature: 'allow-write',
                without: 'Writing a file outside the working directory needs approval by your program; other writes pass.',
                startsOff: 'If you turned it off, it stays off: it lets Claude overwrite files without asking.',
            },
            {
                feature: 'allow-bash',
                without: 'Your program must approve commands, except simple ones such as mkdir.',
                startsOff: 'If you turned it off, it stays off: it lets Claude run any command without asking.',
            },
            {
                feature: 'lsp-tools',
                without: 'Each use of the language server tools needs approval by your program.',
                startsOff: 'If you turned it off, it stays off: it lets these tools run without asking.',
            },
        ],
        uses: [],
        skills: [],
    },
    {
        id: 'omc-diagnostics',
        title: 'Find out why OMC misbehaves',
        summary: 'Record failures of OMC itself, so that omc crash list can show what broke.',
        group: 'sessions',
        core: [
            {
                feature: 'crash-log',
                onBecause: 'Nothing is sent unless you set a Sentry address or confirm a GitHub report yourself.',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'process-registry',
                without: 'You cannot look up language servers or council helpers that a crashed session left running.',
            },
            {
                feature: 'tools-info',
                without: 'Claude cannot look up OMC\'s version, folders and settings with a tool.',
            },
            {
                feature: 'debug',
                without: 'OMC\'s scripts do not print the errors they normally hide.',
                startsOff: 'It prints many technical messages; turn it on only while you look for a fault.',
            },
            {
                feature: 'hook-timing',
                without: 'You cannot see which OMC script is slow, unless session tracing is on.',
                startsOff: 'Not needed while Record tool calls in the trace (trace-events) is on; that writes the same times.',
            },
            {
                feature: 'policy-file',
                without: 'omc doctor conflicts does not check your policy file.',
                startsOff: 'It has an effect only if you have written a policy file, .omc/policy.jsonc.',
            },
            {
                feature: 'tool-response-probe',
                without: 'No record of the form in which Claude Code returns tool results.',
                startsOff: 'It is a check for OMC developers and needs a file name from you.',
            },
            {
                feature: 'start-fingerprint',
                without: 'omc doctor cache cannot show which start texts change between sessions.',
                startsOff: 'It is a measurement for developers and changes nothing in your sessions.',
            },
        ],
        uses: [],
        skills: [
            'omc-doctor',
        ],
    },
    {
        id: 'omc-updates',
        title: 'Keep OMC up to date',
        summary: 'Hear about new switches, or let an OMC installed with npm update itself. The plugin uses only the notice.',
        group: 'sessions',
        core: [],
        choices: [
            {
                id: 'update-help',
                title: 'How you keep up',
                pick: 'any',
                of: [
                    {
                        feature: 'whats-new-notice',
                    },
                    {
                        feature: 'auto-update-silent',
                    },
                ],
            },
        ],
        addons: [
            {
                feature: 'auto-upgrade-prompt',
                without: 'The update message only says how to update later, not to run omc update now.',
            },
        ],
        uses: [],
        skills: [
            'whats-new',
        ],
    },
];
export const standalone = [
    {
        feature: 'disable-tools',
        kind: 'OFF_SWITCH',
        reason: 'Takes OMC tools away from Claude; you type the names of the kinds you do not want.',
    },
    {
        feature: 'plugin-dir',
        kind: 'DEV_ONLY',
        reason: 'Runs OMC from a local copy of its code, for people who develop OMC.',
    },
    {
        feature: 'profiles',
        kind: 'DEPRECATED',
        reason: 'Deprecated: separate Claude setups by name, removed in the next major version.',
    },
    {
        feature: 'term-prompt',
        kind: 'ONE_COMMAND',
        reason: 'One terminal command: you ask Claude from the shell and get the answer there.',
    },
    {
        feature: 'friction-hygiene',
        kind: 'ONE_COMMAND',
        reason: 'Adds counts to one report, omc session friction report, that you run yourself.',
    },
    {
        feature: 'native-first',
        kind: 'GENERAL_RULE',
        reason: 'Adds one reminder to use Claude Code\'s own commands for plain requests.',
    },
    {
        feature: 'onboarding',
        kind: 'GENERAL_RULE',
        reason: 'A one-time tour of OMC\'s main features; it ends when each item is tried or declined.',
    },
    {
        feature: 'claude-md-management',
        kind: 'GENERAL_RULE',
        reason: 'On by default; keeps the OMC text in your global CLAUDE.md up to date.',
    },
    {
        feature: 'bash-history',
        kind: 'GENERAL_RULE',
        reason: 'On by default; adds Claude\'s successful commands to your bash history.',
    },
    {
        feature: 'telemetry',
        kind: 'OWN_CONSENT',
        reason: 'Sends anonymous update messages to an address you set, so it needs your separate consent.',
    },
];
