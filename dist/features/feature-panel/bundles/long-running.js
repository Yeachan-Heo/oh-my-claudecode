export const bundles = [
    {
        id: 'ultragoal-review',
        title: 'Reviewed ultragoal runs',
        summary: 'Let a long run of many goals finish only after review agents have approved its code.',
        group: 'long-running',
        core: [
            {
                feature: 'ultragoal-strict-gate',
                onBecause: 'It refuses only the end of an ultragoal run that has no recorded reviews.',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'ultragoal-inspect',
                without: 'You have no command that finds errors in a saved plan.',
            },
            {
                feature: 'ultragoal-ask-guard',
                without: 'There is no record of the questions that held a run up.',
                onBecause: 'It only keeps a log. Refusing needs the option Let a stuck ultragoal stop.',
            },
            {
                feature: 'ultragoal-append-guard',
                without: 'A goal added to a plan that one /goal closed all at once is saved but never started.',
                onBecause: 'It refuses only new goals in a plan that one /goal closed all at once.',
            },
            {
                feature: 'ultragoal-boundary-review',
                without: 'Goals before the last one can be completed without a review.',
                startsOff: 'Two paid reviews run for every goal, not only for the last one.',
            },
            {
                feature: 'reward-guard',
                without: 'Claude can edit the file that holds your ratings.',
                startsOff: 'Only for people who rate goals, and a script can still get past it.',
            },
        ],
        uses: [],
        skills: [
            'ultragoal',
        ],
    },
    {
        id: 'ralph-runs',
        title: 'Repeat work until the checks pass',
        summary: 'Paid worker and reviewer sessions repeat until the check commands in your prd.json succeed.',
        group: 'long-running',
        core: [
            {
                feature: 'ralph-loop',
                onBecause: 'It costs nothing until you start a loop, and then it asks you to confirm the number of sessions.',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'guards-factcheck',
                without: 'Ralph can report files as changed that do not exist.',
                startsOff: 'Inside omc ralph loop Claude normally may not run this check, and it would report that as a problem.',
            },
            {
                feature: 'ralph-verify-reuse',
                without: 'Ralph runs every check again even if nothing has changed.',
                startsOff: 'An old result can hide a failure caused by something git does not track.',
            },
            {
                feature: 'afk-user-settings',
                without: 'Your own hooks and permissions do not apply in unattended sessions.',
                startsOff: 'Whatever your settings allow then happens with nobody watching.',
            },
        ],
        uses: [],
        skills: [
            'ralph',
        ],
    },
    {
        id: 'graph-flows',
        title: 'Graph runs that wait and branch',
        summary: 'Let a graph, a file of steps OMC runs, wait for you or GitHub, take branches and stop cleanly.',
        group: 'long-running',
        core: [],
        choices: [
            {
                id: 'parts',
                title: 'What a graph run can do',
                pick: 'all',
                of: [
                    {
                        feature: 'graph-waits',
                        without: 'A step cannot wait for a time, for GitHub or for your answer.',
                        onBecause: 'It sends only the questions and alerts that you write into a graph, to channels you set up.',
                    },
                    {
                        feature: 'graph-output-route',
                        without: 'A step\'s output cannot decide which step comes next.',
                    },
                    {
                        feature: 'graph-signal-cleanup',
                        without: 'Programs that a run started can go on after you interrupt it.',
                    },
                ],
            },
        ],
        addons: [
            {
                feature: 'graph-when',
                without: 'Graphs that skip steps by a condition are refused.',
                startsOff: 'A skipped step counts as succeeded, so a missed check is easy to overlook.',
            },
            {
                feature: 'graph-targets',
                without: 'Command steps run directly on your computer.',
                startsOff: 'You have to add a container first, and with Kubernetes your code goes to the cluster.',
            },
            {
                feature: 'graph-gc',
                without: 'Old runs stay on the disk until you delete their folders yourself.',
                startsOff: 'Deleted runs cannot be brought back.',
            },
        ],
        uses: [],
        skills: [
            'graph',
            'graph-design',
        ],
    },
    {
        id: 'stuck-agent',
        title: 'Catch an agent going in circles',
        summary: 'Tell Claude when its calls or results repeat, and let an agent report that it is stuck.',
        group: 'long-running',
        core: [],
        choices: [
            {
                id: 'signs',
                title: 'Signs of a stuck agent',
                pick: 'all',
                of: [
                    {
                        feature: 'loop-guard',
                        mode: 'warn',
                        without: 'Claude can make the same call again and again and gets no note.',
                        onBecause: 'In the mode warn it only adds a note and refuses nothing.',
                    },
                    {
                        feature: 'stall-warning',
                        mode: 'warn',
                        without: 'Nobody is told when different calls keep bringing old results.',
                    },
                    {
                        feature: 'report-stuck',
                        without: 'An agent has no tool to tell you that it cannot go on.',
                        onBecause: 'Nothing is sent until you turn on the agent-stuck event in your notifications.',
                    },
                    {
                        feature: 'cadence-hint',
                        without: 'A long run can go on for many rounds with only status reports.',
                    },
                ],
            },
        ],
        addons: [],
        uses: [],
        skills: [
            'stuck',
        ],
    },
    {
        id: 'unattended-runs',
        title: 'Long work while you are away',
        summary: 'Keep the computer awake and report runs left open. Parts that resume paused work start off.',
        group: 'long-running',
        core: [],
        choices: [
            {
                id: 'basics',
                title: 'While you are away',
                pick: 'all',
                of: [
                    {
                        feature: 'keep-awake',
                        without: 'The computer can fall asleep in the middle of Claude\'s work.',
                    },
                    {
                        feature: 'stale-run-watchdog',
                        without: 'Nobody tells you about a run that a crash left open.',
                    },
                ],
            },
        ],
        addons: [
            {
                feature: 'wait',
                without: 'A session stopped by the usage limit can stay stopped until you come back.',
                startsOff: 'It runs in the background and spends your quota with nobody watching. Needs tmux.',
            },
            {
                feature: 'recover',
                without: 'After a restart you have to find and reopen each long run yourself.',
                startsOff: 'Each session you resume uses tokens. It needs tmux.',
            },
            {
                feature: 'panel-quota-wait',
                without: 'Team workers stay stopped after another provider\'s quota resets.',
                startsOff: 'It sends your provider key to an address you set, and works only while omc wait runs.',
            },
            {
                feature: 'standing-consents',
                without: 'A run waits at each permission prompt until you answer.',
                startsOff: 'Requests you approved in advance then run with nobody looking at them.',
            },
            {
                feature: 'escalation',
                without: 'Unconfirmed omc escalate problems are not listed at start or sent to chat again.',
                startsOff: 'It sends messages to your chat apps.',
            },
        ],
        uses: [],
        skills: [],
    },
    {
        id: 'stop-order',
        title: 'Merge end-of-turn reminders',
        summary: 'Get one joined reply when Claude wants to stop. A stricter rule for reviews by Codex starts off.',
        group: 'long-running',
        core: [],
        choices: [
            {
                id: 'parts',
                title: 'End-of-turn handling',
                pick: 'all',
                of: [
                    {
                        feature: 'stop-primary',
                        without: 'Up to five checks answer separately when Claude wants to stop.',
                    },
                    {
                        feature: 'stop-gate-strict-critic',
                        without: 'In ralph, a Codex review that ran inside a longer command counts too.',
                        startsOff: 'A Codex review inside a longer command then no longer counts, and asking again costs money.',
                    },
                ],
            },
        ],
        addons: [
            {
                feature: 'stop-gate-fallthrough',
                without: 'A run marked complete can still hold Claude, and any ended run can hide unfinished team work.',
                startsOff: 'It lets a run marked complete stop, and lets team work hold Claude after any ended run.',
            },
            {
                feature: 'todo-stop-reason-fields',
                without: 'Some cancels and login errors are not recognized, and Claude is told to keep working.',
                startsOff: 'More stops pass without a check, so a run could end too early.',
            },
        ],
        uses: [],
        skills: [
            'cancel',
        ],
    },
    {
        id: 'autopilot-runs',
        title: 'Shape autopilot runs',
        summary: 'Set limits, pauses and stages for autopilot, the mode that builds a feature by itself.',
        group: 'long-running',
        core: [],
        choices: [
            {
                id: 'kind',
                title: 'What to shape',
                pick: 'any',
                of: [
                    {
                        feature: 'autopilot-settings',
                    },
                    {
                        feature: 'autopilot-workflows',
                        startsOff: 'You write it by hand. Each run you start uses paid model time and needs Linux.',
                    },
                ],
            },
        ],
        addons: [],
        uses: [],
        skills: [
            'autopilot',
        ],
    },
    {
        id: 'scheduled-watch',
        title: 'Chat alerts for git and GitHub events',
        summary: 'Get a chat message about new commits and quiet terminals; GitHub if you ask. You start the watcher yourself.',
        group: 'long-running',
        core: [
            {
                feature: 'event-watch',
                onBecause: 'It sends nothing until you run omc event-watch start, and then only to the chat you connected.',
            },
        ],
        choices: [],
        addons: [],
        uses: [
            {
                anyOf: [
                    'telegram',
                    'discord',
                    'slack',
                    'webhook',
                    'feishu',
                ],
            },
        ],
        skills: [],
    },
];
export const standalone = [
    {
        feature: 'autoresearch-loop',
        kind: 'GENERAL_RULE',
        reason: 'Changes only autoresearch runs; every other session stays as it is.',
    },
    {
        feature: 'bg-task-limit',
        kind: 'GENERAL_RULE',
        reason: 'You write one number; in a project file it limits that project, in your user file every project.',
    },
    {
        feature: 'report-metric',
        kind: 'SINGLE_TOOL',
        reason: 'Adds one tool; its charts show only in the OMC status line with metrics turned on.',
    },
    {
        feature: 'change-window',
        kind: 'GENERAL_RULE',
        reason: 'Only shows a note; you set up the blocking per project with omc change-window install.',
    },
    {
        feature: 'cron',
        kind: 'ONE_COMMAND',
        reason: 'Needs only your own script when the output stays in a file; for messages, connect a chat.',
    },
];
