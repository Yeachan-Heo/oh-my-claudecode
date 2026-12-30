export const bundles = [
    {
        id: 'team-run',
        title: 'Run a team of AI workers',
        summary: 'Start several AI programs on one job with omc team, with load and file warnings and a count of results.',
        group: 'teams',
        core: [
            {
                feature: 'runtime-v2',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'host-load-gate',
                mode: 'warn',
                without: 'A team starts on a busy computer with no warning.',
                onBecause: 'In warn mode the start goes on after one warning line.',
            },
            {
                feature: 'worker-lean-start',
                without: 'Each worker also reads notices and lists meant for your own session.',
            },
            {
                feature: 'team-phase-guard',
                without: 'The team skill can start its final check early and repeat fixes with no firm limit.',
                onBecause: 'It refuses only a final check with open tasks and ends a run after too many fix rounds.',
            },
            {
                feature: 'team-track-record',
                without: 'No record shows which program and role finished its tasks.',
            },
            {
                feature: 'file-locks',
                without: 'Claude gets no warning when another agent is editing the same file.',
            },
            {
                feature: 'guards-sentinel',
                without: 'The team skill reports success without checking its own claims.',
                startsOff: 'After one failed check it needs two clean ones, and its quick mode does not check that tests passed.',
            },
            {
                feature: 'team-ops',
                without: 'Teams have at most 20 workers, use Claude Code and share one folder.',
                startsOff: 'Set by hand: you write the values in a config file.',
            },
            {
                feature: 'team-runtime',
                without: 'Slow or stuck workers are handled with OMC\'s standard waiting times.',
                startsOff: 'Set by hand: it holds separate options, and most teams need none of them.',
            },
            {
                feature: 'team-routing',
                without: 'Every role uses Claude unless you name a program in the command.',
                startsOff: 'Set by hand, and the program you choose receives the task text.',
            },
            {
                feature: 'team-custom-providers',
                without: 'Only the AI programs that OMC already knows can be workers.',
                startsOff: 'It runs a program that you must first describe in your config file.',
            },
        ],
        uses: [],
        skills: [
            'team',
        ],
    },
    {
        id: 'team-delivery',
        title: 'How team work reaches your branch',
        summary: 'Workers open pull requests, or OMC merges their commits into your branch. You pick one of the two.',
        group: 'teams',
        core: [],
        choices: [
            {
                id: 'delivery',
                title: 'How finished work arrives',
                pick: 'one',
                of: [
                    {
                        feature: 'team-pr-flow',
                        startsOff: 'Claude workers cannot run gh pr merge, so every pull request waits for you.',
                    },
                    {
                        feature: 'teams-auto-merge',
                        startsOff: 'Changes land in your branch before anyone has reviewed them.',
                    },
                ],
            },
        ],
        addons: [
            {
                feature: 'team-stack-base',
                without: 'A task cannot start from the commit of another task.',
            },
        ],
        uses: [
            {
                anyOf: [
                    'runtime-v2',
                ],
            },
        ],
        skills: [
            'team',
            'stacked-delivery',
        ],
    },
    {
        id: 'team-worker-safety',
        title: 'Limit and check team workers',
        summary: 'Check the programs a team starts and take extra tools from read-only runs. Stricter limits start off.',
        group: 'teams',
        core: [],
        choices: [
            {
                id: 'checks',
                title: 'Checks on workers',
                pick: 'all',
                of: [
                    {
                        feature: 'team-read-guard',
                        options: [
                            {
                                name: 'OMC_TEAM_WORKER_PERMISSIONS',
                                mode: 'guarded',
                            },
                        ],
                        without: 'Claude workers in reading roles can edit files and run any command.',
                        startsOff: 'Workers that write are also refused commands your rules do not allow, instead of asking you.',
                    },
                    {
                        feature: 'restricted-surface',
                        without: 'Read-only runs of omc ask keep their MCP servers, and Codex keeps web search.',
                        onBecause: 'Takes MCP servers only from runs that should just read; Codex also loses web search.',
                    },
                    {
                        feature: 'worker-binary-attest',
                        without: 'A worker starts even if another user of the computer could have changed its program.',
                        onBecause: 'Refuses only a worker whose program others can change or have just replaced.',
                    },
                    {
                        feature: 'worker-descriptor-trust-check',
                        without: 'Saved starts get no check of their own; the program lookup still refuses temporary folders.',
                        onBecause: 'Refuses only saved starts that point to a temporary folder.',
                    },
                ],
            },
        ],
        addons: [
            {
                feature: 'team-container',
                mode: 'docker',
                without: 'Workers run directly on this computer and can reach all your files.',
                startsOff: 'Needs Docker or Podman and an image that holds the worker program.',
            },
        ],
        uses: [
            {
                anyOf: [
                    'runtime-v2',
                ],
            },
        ],
        skills: [
            'team',
        ],
    },
    {
        id: 'subagent-reports',
        title: 'Complete reports from subagents',
        summary: 'Send an OMC agent back when its report is missing or incomplete, and keep each report for later.',
        group: 'teams',
        core: [
            {
                feature: 'subagent-stop-gate',
                onBecause: 'It sends an agent back at most three times and then lets it stop.',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'subagent-report-strict',
                without: 'A verdict that a critic only quotes can be recorded as its real one.',
            },
            {
                feature: 'agent-result',
                without: 'Once a report is out of the chat, Claude must run the agent again to get it.',
            },
            {
                feature: 'agent-yield',
                without: 'Agents answer in plain text only, and Claude has to pick out the facts itself.',
                onBecause: 'It holds only agents that were asked for a structured result, at most three times.',
            },
            {
                feature: 'subagent-questions',
                without: 'An agent that needs a decision from you guesses, or its question gets lost.',
            },
            {
                feature: 'bg-jobs-gate',
                without: 'An agent can report before the tests or builds it started have finished.',
                startsOff: 'It also lets Claude stop during a long OMC run while any background work is still going.',
            },
            {
                feature: 'verdict-gate',
                without: 'A review by one of your own agents can end without a clear yes or no.',
                startsOff: 'It checks nothing until you list agent types in OMC_VERDICT_GATE_AGENTS.',
            },
        ],
        uses: [],
        skills: [],
    },
    {
        id: 'session-coordinator',
        title: 'Coordinate several sessions',
        summary: 'Let one session start, message and stop other Claude sessions, in folders you allow.',
        group: 'teams',
        core: [
            {
                feature: 'coordinator-mcp-mutations',
                onBecause: 'Without it Claude can only look at sessions. It starts them only in folders you list.',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'coordinator',
                without: 'Only sessions that Claude started can be steered, not those you opened yourself.',
                onBecause: 'Sessions you open yourself get no approval gates, so their questions and permission requests are not held.',
            },
            {
                feature: 'hub',
                without: 'You follow the sessions through Claude or the terminal, not on a web page.',
                startsOff: 'You start this page yourself, and other programs on this computer can read it.',
            },
        ],
        uses: [],
        skills: [],
    },
    {
        id: 'acp-agents',
        title: 'Run another coding agent (ACP)',
        summary: 'Let Claude give a task to another coding agent, such as Codex, and use its answer. Its provider bills you.',
        group: 'teams',
        core: [
            {
                feature: 'acp',
                onBecause: 'A task goes out only when you or Claude hand one over; that run is billed by the other provider.',
            },
            {
                feature: 'tools-acp',
                onBecause: 'Claude needs this tool to hand over a task. By default, file changes it asks about are refused.',
            },
        ],
        choices: [],
        addons: [],
        uses: [],
        skills: [],
    },
    {
        id: 'a2a-peers',
        title: 'Exchange tasks with A2A agents',
        summary: 'Let Claude send tasks to agents that run elsewhere, check on them and cancel them.',
        group: 'teams',
        core: [
            {
                feature: 'a2a',
                onBecause: 'Only agents on your list or the project\'s get messages. Answering others with paid runs is a separate option.',
            },
            {
                feature: 'tools-a2a',
                onBecause: 'Claude needs these tools to send a task. They reach only agents that are listed or that you accepted.',
            },
        ],
        choices: [],
        addons: [],
        uses: [],
        skills: [],
    },
];
export const standalone = [
    {
        feature: 'board',
        kind: 'ONE_COMMAND',
        reason: 'Works through your own list with paid Claude sessions, separate from the teams of omc team.',
    },
    {
        feature: 'delegate',
        kind: 'GENERAL_RULE',
        reason: 'Only for an agent with its own mail or calendar account. You set its limits in a file.',
    },
    {
        feature: 'batch',
        kind: 'OWN_SERVICE',
        reason: 'Uses a separate paid batch service with an API key and a plan file that you write.',
    },
    {
        feature: 'team-report',
        kind: 'ONE_COMMAND',
        reason: 'Counts what people did on GitHub, not what agents did. Needs the gh program.',
    },
    {
        feature: 'herdr-bridge',
        kind: 'OWN_SERVICE',
        reason: 'Works only inside Herdr, the terminal program that shows the status.',
    },
    {
        feature: 'mission-board-serve',
        kind: 'ONE_COMMAND',
        reason: 'Shows one web page that you start with a command. It needs no other switch.',
    },
];
