export const bundles = [
    {
        id: 'verified-done',
        title: 'No done without a check',
        summary: 'Stop a claim of finished work with no passing check. Reads claims in English, Korean and Russian only.',
        group: 'code',
        starter: 3,
        core: [
            {
                feature: 'discipline',
                onBecause: 'Holding the turn is the purpose. It lets go after three holds per edit; the extra work uses tokens.',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'fresh-test',
                mode: '1',
                without: 'After the holds are used up, no later note says that the last edit is unchecked.',
            },
            {
                feature: 'drift-guard-question-exempt',
                without: 'A question with a word like done can count as a claim and hold the turn.',
                startsOff: 'Fewer messages are checked, so a real claim can be missed.',
            },
            {
                feature: 'finalize',
                without: 'Any one passing check is enough; your full list of final commands is not required.',
                startsOff: 'Does nothing until you save your commands and arm a session with omc finalize.',
            },
            {
                feature: 'ci-evidence',
                without: 'omc finalize run repeats on this computer what GitHub has already checked.',
                startsOff: 'Needs a signed record that you make with omc ci-evidence and your own key.',
            },
            {
                feature: 'tdd-guard',
                mode: '1',
                without: 'Claude can write the code first and the test later, or no test at all.',
                startsOff: 'Once Claude calls the tdd skill, source edits without a test first are refused until the session ends.',
            },
        ],
        uses: [],
        skills: [
            'discipline',
            'verify',
            'tdd',
        ],
    },
    {
        id: 'edit-checks',
        title: 'Lint after edits, tests at end of turn',
        summary: 'With commands saved in /omc-setup, lint each edited file; failing tests also hold the turn.',
        group: 'code',
        starter: 2,
        core: [
            {
                feature: 'auto-check',
                onBecause: 'It acts only in projects you save in setup, and tests hold a turn only if you save a test command.',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'formatter',
                without: 'Edited files keep the layout Claude gave them.',
                startsOff: 'Rewrites edited files in every project that has a formatter installed.',
            },
            {
                feature: 'code-simplifier',
                without: 'Long or repeated code stays as Claude wrote it until you ask for a cleanup.',
                startsOff: 'Uses tokens at the end of each turn with uncommitted code, and also edits changes you made yourself.',
            },
        ],
        uses: [],
        skills: [
            'omc-setup',
        ],
    },
    {
        id: 'code-navigation',
        title: 'Find the right code faster',
        summary: 'Help Claude find a function, what calls it and the right file without reading the whole project.',
        group: 'code',
        core: [
            {
                feature: 'tools-code',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'code-pointers',
                without: 'Your requests carry no hint to the matching code, so Claude searches for it first.',
            },
            {
                feature: 'repo-map',
                without: 'Claude has no overview of the most used functions and has to open files to get one.',
            },
            {
                feature: 'grep-context',
                without: 'Text search results do not say which function a line is in.',
            },
            {
                feature: 'grouped-output',
                without: 'Structure search and language server results repeat the file path for every match.',
            },
            {
                feature: 'semantic-index',
                without: 'Code is found only by the words in it, not by a description.',
                startsOff: 'Needs an embedding model; with a remote service your code is sent there.',
            },
            {
                feature: 'tools-codegraph',
                without: 'Claude cannot use a map you already keep in the CodeGraph program.',
                startsOff: 'Needs the separate CodeGraph program and its index in the project.',
            },
            {
                feature: 'lsp-daemon',
                without: 'Each session starts its own language servers and needs memory for them.',
                startsOff: 'Keeps a background process running for up to 30 minutes after the last session.',
            },
        ],
        uses: [],
        skills: [
            'learn-codebase',
        ],
    },
    {
        id: 'careful-edits',
        title: 'Edit by line number, refuse stale files',
        summary: 'Edit by line number with a file tag, so a file that changed since it was read is refused.',
        group: 'code',
        core: [
            {
                feature: 'tools-edit',
            },
            {
                feature: 'hashline',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'tools-patch',
                without: 'Claude cannot apply one patch to several files and undo it as a whole.',
            },
        ],
        uses: [],
        skills: [],
    },
    {
        id: 'lean-reading',
        title: 'Read less, keep more context',
        summary: 'Keep large and repeated file reads out of the conversation. The basic limit is already on by default.',
        group: 'code',
        core: [
            {
                feature: 'read-budget',
                onBecause: 'It warns before it refuses, and it never blocks a read of chosen lines of the file.',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'read-skeleton',
                without: 'The first full read of a large source file gives the whole text and a warning, not an outline.',
            },
            {
                feature: 'read-dedup',
                without: 'Claude can read an unchanged file in full again, and the conversation holds it twice.',
                onBecause: 'It refuses a repeat read once; asking again right away works.',
            },
            {
                feature: 'rules-injector',
                without: 'Rules that Claude Code already loaded can appear twice.',
            },
            {
                feature: 'bash-intercept',
                without: 'Shell commands such as head and tail can still print large parts of a file.',
                startsOff: 'You set it by hand with a list of rule names, such as cat,sed,tail.',
            },
            {
                feature: 'agent-reminder',
                without: 'Nothing suggests an agent when Claude searches many times itself, so all results stay in the conversation.',
            },
        ],
        uses: [],
        skills: [],
    },
    {
        id: 'skill-library',
        title: 'Keep the skill set tidy',
        summary: 'Turn bundled skills off by list, and make learned skills start only on a close match.',
        group: 'code',
        core: [],
        choices: [
            {
                id: 'parts',
                title: 'Skill control',
                pick: 'all',
                of: [
                    {
                        feature: 'skill-states',
                        without: 'Your lists that turn bundled skills off are ignored.',
                        onBecause: 'It refuses only the skills you put on the off list.',
                    },
                    {
                        feature: 'skill-strict-fuzzy',
                        without: 'One short word in your message can start a learned skill that uses fuzzy matching.',
                    },
                ],
            },
        ],
        addons: [
            {
                feature: 'skill-curator',
                without: 'Learned skills you no longer use stay active, and Claude can edit skills you locked.',
                startsOff: 'Works in the background and moves learned skills unused for 30 days to an archive.',
            },
            {
                feature: 'tuner',
                without: 'Project skills and saved instructions keep their text until someone changes it by hand.',
                startsOff: 'Makes paid model calls once a day and sends them text from past sessions.',
            },
        ],
        uses: [],
        skills: [
            'skill',
            'curate-skills',
            'tune',
        ],
    },
    {
        id: 'project-extensions',
        title: 'Your own tools and skill servers',
        summary: 'Let Claude use servers your skills name, or tool files you wrote. OMC\'s next major version drops the files.',
        group: 'code',
        core: [],
        choices: [
            {
                id: 'kind',
                title: 'What to add',
                pick: 'any',
                of: [
                    {
                        feature: 'skill-mcp',
                        startsOff: 'It starts a skill\'s server or sends calls to its web address.',
                    },
                    {
                        feature: 'tools-custom',
                        startsOff: 'Deprecated: the next major version removes it. The files run as code with your rights.',
                    },
                ],
            },
        ],
        addons: [
            {
                feature: 'trust-project-tools',
                without: 'Tools, skill servers and agents that the project names are refused.',
                startsOff: 'Lets a cloned repository name programs that run on this computer.',
            },
            {
                feature: 'trust-project-skills',
                without: 'Learned skills in the repository are not added to your messages, and their servers are refused.',
                startsOff: 'Already on unless you turned it off; a cloned project can add skills.',
            },
        ],
        uses: [],
        skills: [],
    },
];
export const standalone = [
    {
        feature: 'instructions',
        kind: 'ONE_COMMAND',
        reason: 'One command. It needs git, the program gh and rules saved in OMC\'s project memory.',
    },
    {
        feature: 'adapt',
        kind: 'ONE_COMMAND',
        reason: 'One command that prints a report about Herdr or OpenClaw and changes nothing.',
    },
    {
        feature: 'temp-cleanup',
        kind: 'GENERAL_RULE',
        reason: 'Works in every session once you choose a mode, and needs no other program.',
    },
    {
        feature: 'alias-resolver',
        kind: 'DEV_ONLY',
        reason: 'Made for the developers of OMC: it only counts which commands are typed.',
    },
    {
        feature: 'annotate',
        kind: 'ONE_COMMAND',
        reason: 'One command that works on a notes file you write yourself; it needs no other setting.',
    },
    {
        feature: 'tools-binary',
        kind: 'SINGLE_TOOL',
        reason: 'Only for compiled files, and it needs Ghidra, a separate program that you install.',
    },
    {
        feature: 'tools-debug',
        kind: 'SINGLE_TOOL',
        reason: 'Needs only a debugger for your language, such as debugpy, dlv or gdb.',
    },
    {
        feature: 'tools-testreport',
        kind: 'SINGLE_TOOL',
        reason: 'Reads one kind of file, the JSON report of the test program Vitest, and needs nothing else.',
    },
];
