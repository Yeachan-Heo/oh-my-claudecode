export const bundles = [
    {
        id: 'pr-review',
        title: 'Save and publish code reviews',
        summary: 'Keep the findings of Claude\'s code reviews as a list with a verdict. Publishing on GitHub is optional.',
        group: 'git',
        core: [
            {
                feature: 'tools-review',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'review-suggest-units',
                without: 'The review skill does not offer to split a change that is too large for one pass.',
            },
            {
                feature: 'review-rounds',
                without: 'Repeated reviews are not numbered, and each one can bring new small remarks.',
                startsOff: 'Later reviews hold back findings, including some serious ones.',
            },
            {
                feature: 'enable-review-submit',
                without: 'Saved reviews stay on this computer; you copy them to GitHub yourself.',
                startsOff: 'It posts under your GitHub account and can withdraw requests for changes that it posted earlier.',
            },
        ],
        uses: [],
        skills: [
            'review',
        ],
    },
    {
        id: 'foreign-pr-check',
        title: 'Check someone else\'s pull request',
        summary: 'Test a stranger\'s pull request in a container, and only read it in review sessions until you approve.',
        group: 'git',
        core: [],
        choices: [
            {
                id: 'parts',
                title: 'Ways to check',
                pick: 'all',
                of: [
                    {
                        feature: 'enable-verify-pr',
                        without: 'The verify-pr skill refuses to run, so Claude cannot test a pull request in a container.',
                        onBecause: 'It runs only when you call it, and posts a report only with --publish.',
                    },
                    {
                        feature: 'psm-pr-consent',
                        without: 'A review session of a stranger\'s pull request starts without asking for your approval.',
                        onBecause: 'It limits only review sessions of pull requests, and you can approve each commit.',
                    },
                ],
            },
        ],
        addons: [],
        uses: [],
        skills: [
            'verify-pr',
            'project-session-manager',
        ],
    },
    {
        id: 'pr-care',
        title: 'Follow your pull requests to merge',
        summary: 'Wake Claude when a pull request changes, link it to its session and suggest who could review it.',
        group: 'git',
        core: [],
        choices: [
            {
                id: 'parts',
                title: 'Pull request help',
                pick: 'all',
                of: [
                    {
                        feature: 'pr-watch',
                        without: 'You have to look on GitHub yourself for comments, failed checks and conflicts.',
                        onBecause: 'A wake-up uses tokens, but only for a pull request you chose to watch.',
                    },
                    {
                        feature: 'session-pr',
                        without: 'You cannot search for the session that worked on a given pull request.',
                    },
                    {
                        feature: 'pr-reviewers',
                        without: 'You get no suggestions about who could review the change.',
                    },
                ],
            },
        ],
        addons: [
            {
                feature: 'fleet',
                without: 'A pull request that Claude keeps failing to fix is not labeled for a person.',
                startsOff: 'It puts labels and comments on GitHub that everyone in the project sees.',
            },
            {
                feature: 'pr-evidence-upload',
                without: 'Claude cannot attach screenshots and logs to a pull request.',
                startsOff: 'It is experimental, sends files to GitHub and needs your login cookie in a file.',
            },
            {
                feature: 'delivery-check',
                without: 'Claude can push and merge without a script of yours agreeing.',
                startsOff: 'You turn it on by hand, because you must write the check script first.',
            },
            {
                feature: 'review-notify',
                without: 'A reviewer hears about the request only from GitHub.',
                startsOff: 'It sends messages to a team chat and needs a Lark or Feishu app.',
            },
        ],
        uses: [],
        skills: [
            'babysit',
            'fix-ci',
            'pr',
            'pr-reviewers',
        ],
    },
    {
        id: 'github-tools',
        title: 'Work with issues and pull requests',
        summary: 'Let Claude read GitHub, or read and change GitLab. The bot, mentions and duplicate check are GitHub only.',
        group: 'git',
        core: [],
        choices: [
            {
                id: 'host',
                title: 'Where your project lives',
                pick: 'any',
                of: [
                    {
                        feature: 'tools-github',
                    },
                    {
                        feature: 'tools-gitlab',
                        startsOff: 'Claude can also change merge requests and push to their branches.',
                    },
                ],
            },
        ],
        addons: [
            {
                feature: 'tracker',
                without: 'A draft issue is not compared with the issues that already exist on GitHub.',
            },
            {
                feature: 'connectors',
                without: 'The omc connectors commands, which collect public GitHub information, refuse to run.',
            },
            {
                feature: 'tools-github-write',
                without: 'Claude has no tool that writes to GitHub from a separate bot account.',
                startsOff: 'It writes to GitHub, merges included, and needs an account that you set up first.',
            },
            {
                feature: 'channel-github',
                without: 'Nobody gets an answer when they mention the bot on GitHub.',
                startsOff: 'Each request starts a Claude run that uses tokens, and the answer is posted on GitHub.',
            },
        ],
        uses: [],
        skills: [
            'issues',
            'issue-create',
            'tracker-triage',
        ],
    },
    {
        id: 'merge-conflicts',
        title: 'Resolve merge conflicts one by one',
        summary: 'Show Claude each conflict left by a git merge, with its lines, and let it settle them one at a time.',
        group: 'git',
        core: [
            {
                feature: 'tools-conflict',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'conflict-hint',
                without: 'Claude is not told about conflicts when it opens a file and has to notice them itself.',
            },
        ],
        uses: [],
        skills: [
            'fix-merge-conflicts',
        ],
    },
    {
        id: 'publish-web',
        title: 'Publish work to a web page',
        summary: 'Put a conversation or a folder online. You pick which; anyone with the link can open it.',
        group: 'git',
        core: [],
        choices: [
            {
                id: 'kind',
                title: 'What to publish',
                pick: 'any',
                of: [
                    {
                        feature: 'publish',
                        startsOff: 'The page is public and replaces everything on the Cloudflare project you name.',
                    },
                    {
                        feature: 'tools-artifact',
                        startsOff: 'Claude can put a folder online by itself; OMC does not ask you first.',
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
        feature: 'teleport-symlink-node-modules',
        kind: 'GENERAL_RULE',
        reason: 'It changes one detail of how omc teleport makes a working copy, and it is on by default.',
    },
    {
        feature: 'integration-branch',
        kind: 'ONE_COMMAND',
        reason: 'It has its own command and skill, and needs nothing but git.',
    },
];
