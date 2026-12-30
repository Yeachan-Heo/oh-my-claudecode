export const bundles = [
    {
        id: 'plan-first',
        title: 'Plan first, then edit',
        summary: 'In the ralplan and deep-interview planning modes, refuse file edits outside the plan folders.',
        group: 'planning',
        starter: 4,
        core: [
            {
                feature: 'plan-phase-write-guard',
                onBecause: 'It refuses edits only in ralplan and deep-interview, and says how to stop.',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'planner-write-guard',
                without: 'The planner agent can write files outside the plans folder.',
                onBecause: 'It limits only the planner agent, not your main session.',
            },
            {
                feature: 'plan-turn-guard',
                without: 'In plan mode, Claude can stop with neither a plan nor a question.',
                onBecause: 'It acts only in plan mode and sends Claude back at most twice per message.',
            },
            {
                feature: 'ralplan-intent',
                without: 'Ralplan starts without writing down the goal, the limits and the open questions.',
            },
            {
                feature: 'replan-hints',
                without: 'New plans do not take your earlier ratings and hints into account.',
            },
            {
                feature: 'quality-gates',
                without: 'Your own review skills do not check a plan before it is finished.',
                startsOff: 'You name the review skills in a config file first, and each review costs model use.',
            },
        ],
        uses: [],
        skills: [
            'plan',
            'ralplan',
            'deep-interview',
        ],
    },
    {
        id: 'saved-plans',
        title: 'Keep and find saved plans',
        summary: 'List and archive saved plans, remind Claude of the latest one, and warn when a recorded plan changes.',
        group: 'planning',
        core: [],
        choices: [
            {
                id: 'parts',
                title: 'Plan helpers',
                pick: 'all',
                of: [
                    {
                        feature: 'plans',
                        without: 'You look through old plans and move them to an archive by hand.',
                    },
                    {
                        feature: 'plan-reminder',
                        without: 'A new session does not mention the latest plan.',
                    },
                    {
                        feature: 'plan-attest-guard',
                        without: 'A plan you recorded can be changed or deleted without Claude noticing.',
                    },
                ],
            },
        ],
        addons: [
            {
                feature: 'plan-copy',
                without: 'Plans stay only in the .omc/plans folder.',
                startsOff: 'You first name the target folder in a config file.',
            },
        ],
        uses: [],
        skills: [
            'plan',
            'plan-attest',
        ],
    },
    {
        id: 'mode-triggers',
        title: 'Which words start OMC modes',
        summary: 'A question about a mode does not start it, and Claude gets a tip about a skill that fits a plain message.',
        group: 'planning',
        core: [],
        choices: [
            {
                id: 'parts',
                title: 'How messages are read',
                pick: 'all',
                of: [
                    {
                        feature: 'keyword-question-gate',
                        without: 'A question about ralph can start work instead of getting an answer.',
                    },
                    {
                        feature: 'stage-hints',
                        without: 'Claude gets no tip about a skill that fits your message.',
                    },
                ],
            },
        ],
        addons: [
            {
                feature: 'task-size',
                without: 'A small task can start a heavy mode such as autopilot.',
                startsOff: 'Most requests of up to 50 words would no longer start autopilot, ralph or ralplan by name.',
            },
            {
                feature: 'keyword-routing',
                without: 'Every built-in trigger word can start its skill.',
                startsOff: 'You list the skills in a config file first.',
            },
            {
                feature: 'magic-keywords',
                without: 'Only the built-in trigger words work.',
                startsOff: 'You write your own words in a config file first.',
            },
        ],
        uses: [],
        skills: [],
    },
    {
        id: 'task-tracking',
        title: 'Keep Claude\'s task list',
        summary: 'Save each agent\'s task list, so that open tasks come back when you resume a session.',
        group: 'planning',
        core: [
            {
                feature: 'task-list',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'task-journal',
                without: 'You see only the current list, not how it changed.',
            },
            {
                feature: 'task-ado',
                without: 'Tasks do not reach Azure DevOps, and its work items do not reach the list.',
                startsOff: 'It sends task texts to Azure DevOps and needs an access token.',
            },
        ],
        uses: [],
        skills: [
            'task-list',
        ],
    },
    {
        id: 'research-runs',
        title: 'Research with a notebook',
        summary: 'Let Claude run Python for a research question, keep every step in a notebook and write a report.',
        group: 'planning',
        core: [
            {
                feature: 'tools-research',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'research-gate',
                without: 'Claude can stop without a final report while a research run is still open.',
                onBecause: 'It sends Claude back at most three times without progress in the research.',
            },
        ],
        uses: [],
        skills: [],
    },
    {
        id: 'agent-ideas',
        title: 'Collect ideas from agents',
        summary: 'Keep questions and ideas from Claude in a list, and get suggestions from recent commits.',
        group: 'planning',
        core: [
            {
                feature: 'wishlist',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'dream',
                without: 'You get no suggestions from recent commits, repeated problems and old plans.',
            },
        ],
        uses: [],
        skills: [],
    },
    {
        id: 'beads',
        title: 'Use the Beads task tool',
        summary: 'Tell Claude that a project uses Beads. Installing its command bd in web sessions starts off.',
        group: 'planning',
        core: [],
        choices: [
            {
                id: 'sessions',
                title: 'Kinds of session',
                pick: 'all',
                of: [
                    {
                        feature: 'beads-detect',
                        without: 'Claude is not told that the project keeps its tasks in Beads.',
                    },
                    {
                        feature: 'beads-web-install',
                        without: 'In a web session you install the bd command yourself.',
                        startsOff: 'It downloads and installs the bd program from the internet.',
                    },
                ],
            },
        ],
        addons: [],
        uses: [],
        skills: [],
    },
];
export const standalone = [
    {
        feature: 'prompt-prerequisites',
        kind: 'GENERAL_RULE',
        reason: 'Works on the headings of your own prompt when ralph or autopilot starts.',
    },
    {
        feature: 'ask-contract',
        kind: 'GENERAL_RULE',
        reason: 'Checks every question window Claude opens, not only questions about plans.',
    },
    {
        feature: 'refine',
        kind: 'ONE_COMMAND',
        reason: 'Improves one file through the refine skill, with two AI programs as judges.',
    },
];
