export const bundles = [
    {
        id: 'strict-security',
        title: 'Lock down what OMC may do',
        summary: 'Turn on all six limits at once with strict mode, or pick single ones. Strict mode wins over single ones.',
        group: 'safety',
        core: [],
        choices: [
            {
                id: 'lockdown',
                title: 'Strict mode or single limits',
                pick: 'any',
                of: [
                    {
                        feature: 'security',
                        startsOff: 'Turns on all six limits below, and none of them can be loosened. Ralph loops end after 200 rounds.',
                    },
                    {
                        feature: 'security-restrict-tool-paths',
                        startsOff: 'Most OMC tools cannot open a file outside the project, even when you ask for it.',
                    },
                    {
                        feature: 'security-python-sandbox',
                        startsOff: 'Research runs can no longer execute Python cells.',
                    },
                    {
                        feature: 'security-disable-project-skills',
                        startsOff: 'Skills that your team keeps in the project for OMC stop loading.',
                    },
                    {
                        feature: 'security-disable-auto-update',
                        startsOff: 'An OMC installed without the plugin stays on its version until you update it.',
                    },
                    {
                        feature: 'security-disable-remote-mcp',
                        startsOff: 'The command omc mcp and skills can no longer use tool servers over the network.',
                    },
                    {
                        feature: 'security-disable-external-llm',
                        startsOff: 'Codex, Gemini and the picture, video and speech tools stop working in OMC.',
                    },
                ],
            },
        ],
        addons: [],
        uses: [],
        skills: [],
    },
    {
        id: 'state-location',
        title: 'Choose where OMC keeps its files',
        summary: 'Keep OMC\'s own files out of unsafe places. You can also put them all in one folder that you choose.',
        group: 'safety',
        core: [],
        choices: [
            {
                id: 'refusals',
                title: 'Places to refuse',
                pick: 'all',
                of: [
                    {
                        feature: 'state-tmp-roots-sensitive',
                        without: 'OMC can keep its files in a workspace folder that you marked under /tmp.',
                        onBecause: 'It affects only folders under /tmp that hold a .omc-workspace file.',
                    },
                    {
                        feature: 'state-migrate-refuse-symlink-ancestors',
                        without: 'Old session files can be copied into a folder that is reached through a link.',
                        onBecause: 'It affects one tool only, state_migrate_non_git, which copies old session files.',
                    },
                ],
            },
        ],
        addons: [
            {
                feature: 'state-dir',
                without: 'Plans and notes stay in the .omc folder of each project and are deleted together with it.',
                startsOff: 'You set it by hand: it needs a folder from you, and old files are not moved there.',
            },
            {
                feature: 'disable-multirepo',
                without: 'Repositories under a folder with a .omc-workspace file share their plans and notes.',
                startsOff: 'It separates plans and notes that your marked workspace shares on purpose.',
            },
        ],
        uses: [],
        skills: [],
    },
    {
        id: 'command-guard',
        title: 'Check risky shell commands',
        summary: 'Refuse broken commands and searches of the whole disk. Five more rules only write a log at first.',
        group: 'safety',
        core: [],
        choices: [
            {
                id: 'rules',
                title: 'Command checks',
                pick: 'all',
                of: [
                    {
                        feature: 'tool-policies',
                        without: 'No rule is checked, not even the ones you enabled yourself.',
                        onBecause: 'It acts only on rules that are enabled; without one it does nothing.',
                    },
                    {
                        feature: 'guard-set',
                        without: 'Cloud, cluster and Terraform deletion, piped scripts and .env access are neither logged nor refused.',
                        onBecause: 'Its five rules only write a log until you tell them to refuse.',
                    },
                    {
                        feature: 'shell-checks',
                        without: 'Broken commands fail only when they run, and system files under /dev are not protected.',
                        onBecause: 'It refuses only commands that cannot work and changes under /dev.',
                    },
                    {
                        feature: 'root-search-guard',
                        without: 'A search of the whole disk can keep the session busy for hours.',
                        onBecause: 'It refuses only searches of the whole disk or home folder, and you can allow one.',
                    },
                    {
                        feature: 'cli-redirection-guard',
                        without: 'In an ultragoal run without its goal, omc cancel can still write to a file with >.',
                        onBecause: 'It matters only in an ultragoal run whose /goal does not match.',
                    },
                ],
            },
        ],
        addons: [
            {
                feature: 'role-bash-guard',
                mode: 'deny',
                without: 'File changes by agents that should only read are not refused.',
                startsOff: 'It also refuses harmless commands of those agents, such as loops, and is not a sandbox.',
            },
        ],
        uses: [],
        skills: [
            'tool-policy-draft',
        ],
    },
    {
        id: 'git-safety',
        title: 'Protect uncommitted work',
        summary: 'Save copies of uncommitted work each turn and before programs run. Can also refuse destructive git commands.',
        group: 'safety',
        starter: 1,
        core: [],
        choices: [
            {
                id: 'protection',
                title: 'Protection',
                pick: 'all',
                of: [
                    {
                        feature: 'git-guardrails',
                        without: 'Claude can discard uncommitted work or push, except in OMC\'s unattended modes.',
                        startsOff: 'It also refuses every git push Claude tries, so you would have to push yourself.',
                    },
                    {
                        feature: 'preserve-dirty',
                        mode: '1',
                        without: 'You can go back only to the start of a turn, except in OMC\'s unattended modes.',
                        onBecause: 'It only makes copies. Refusing commands needs the separate mode require.',
                    },
                ],
            },
        ],
        addons: [
            {
                feature: 'auto-checkpoint',
                without: 'No restore point is saved for a turn, and the copies before programs stop too.',
            },
            {
                feature: 'auto-commit',
                without: 'Claude\'s changes stay uncommitted until you or Claude commit them.',
                startsOff: 'It commits to your current branch after every turn, including changes you made yourself.',
            },
        ],
        uses: [],
        skills: [
            'undo',
        ],
    },
    {
        id: 'write-checks',
        title: 'Refuse risky file edits',
        summary: 'Refuse edits that add risky code or change generated files. Risky code written by a shell command passes.',
        group: 'safety',
        core: [],
        choices: [
            {
                id: 'checks',
                title: 'Edit checks',
                pick: 'all',
                of: [
                    {
                        feature: 'security-patterns',
                        without: 'Edits with risky calls such as eval( are not stopped.',
                        onBecause: 'It reads only the new text of file edits, but ordinary uses of eval( or exec( are refused too.',
                    },
                    {
                        feature: 'generated-file-guard',
                        without: 'Claude can edit a generated file, and the next build wipes out the change.',
                        onBecause: 'It refuses only files marked as generated by their name or by a comment at the top.',
                    },
                ],
            },
        ],
        addons: [
            {
                feature: 'content-rules',
                without: 'Only the built-in checks apply; you cannot add rules of your own.',
                startsOff: 'Does nothing until you write rule files.',
            },
            {
                feature: 'session-guard',
                without: 'Claude can edit files in every folder; you cannot limit a session to one.',
                startsOff: 'Acts only after you freeze a folder with the guard skill.',
            },
        ],
        uses: [],
        skills: [
            'guard',
        ],
    },
    {
        id: 'tamper-checks',
        title: 'Altered hooks and risky downloads',
        summary: 'Stop pull requests that widen Claude\'s permissions and scan downloaded skills. A file check starts off.',
        group: 'safety',
        core: [],
        choices: [
            {
                id: 'checks',
                title: 'Checks',
                pick: 'all',
                of: [
                    {
                        feature: 'hook-integrity',
                        mode: 'warn',
                        without: 'OMC saves no fingerprints of its hook files by itself, so a changed one goes unnoticed.',
                        startsOff: 'It refuses plain copies into your home folder, and its warnings go only to a debug log.',
                    },
                    {
                        feature: 'pr-authority-gate',
                        without: 'Claude can open a pull request that gives Claude Code more rights.',
                        onBecause: 'It refuses only gh pr create, and OMC_PR_AUTHORITY_ACK=1 in front lets the command pass.',
                    },
                    {
                        feature: 'skill-scan',
                        without: 'A skill from a web address is imported without a scan.',
                    },
                ],
            },
        ],
        addons: [
            {
                feature: 'injection-scan',
                without: 'Commands that look planted by a web page run like any other.',
                startsOff: 'It interrupts honest commands too, and a classifier you set would receive the text of calls.',
            },
        ],
        uses: [],
        skills: [
            'skill',
        ],
    },
    {
        id: 'private-data',
        title: 'Stop private text from getting out',
        summary: 'Keep credentials and local paths off GitHub, drop <private> text, and allow off-record sessions.',
        group: 'safety',
        core: [],
        choices: [
            {
                id: 'parts',
                title: 'What to protect',
                pick: 'all',
                of: [
                    {
                        feature: 'public-boundary',
                        without: 'Private text can reach GitHub in a push, issue or comment.',
                        onBecause: 'It checks only what goes to GitHub, and refuses private text and text it cannot read.',
                    },
                    {
                        feature: 'private-tags',
                        without: 'Text inside <private> tags is stored like any other text.',
                    },
                    {
                        feature: 'off-record',
                        without: 'You cannot mark a session so that OMC sends nothing from it.',
                        onBecause: 'It acts only in a session you mark as off the record.',
                    },
                ],
            },
        ],
        addons: [
            {
                feature: 'redact-tool-output',
                without: 'Claude reads keys and passwords that show up in files and command output.',
                startsOff: 'Claude then sees masks in place of keys, and it cannot write a masked line back into a file.',
            },
        ],
        uses: [],
        skills: [],
    },
    {
        id: 'secret-store',
        title: 'Use secrets without showing them',
        summary: 'Keep secrets outside the chat and fill them into commands you approve. Failed output is not masked.',
        group: 'safety',
        core: [
            {
                feature: 'tools-secrets',
                onBecause: 'A command that uses a secret waits for your approval.',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'secrets-probe',
                without: 'OMC keeps no record of the input forms your Claude Code supports.',
                startsOff: 'A test record for OMC developers; the secret tools do not need it.',
            },
        ],
        uses: [],
        skills: [],
    },
    {
        id: 'trial-sandbox',
        title: 'Try changes in a separate copy',
        summary: 'Let Claude, or you in a terminal, test changes in a copy of the project. It is not a security sandbox.',
        group: 'safety',
        core: [],
        choices: [
            {
                id: 'access',
                title: 'Who works with the copies',
                pick: 'any',
                of: [
                    {
                        feature: 'tools-sandbox',
                    },
                    {
                        feature: 'sandbox',
                    },
                ],
            },
        ],
        addons: [],
        uses: [],
        skills: [],
    },
    {
        id: 'protected-effects',
        title: 'Send outside actions to your approver',
        summary: 'Your own program allows or refuses each protected action. Needs that program and a rules file.',
        group: 'safety',
        core: [
            {
                feature: 'effect-accept',
                onBecause: 'Details of an action go only to the program you name in OMC_EFFECT_PROVIDER_CMD.',
            },
            {
                feature: 'tools-effect',
                onBecause: 'Claude needs this tool to send the action to your program.',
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
        feature: 'tools-http',
        kind: 'OWN_SERVICE',
        reason: 'For other programs on this computer; you set a token and start its server yourself.',
    },
    {
        feature: 'text-toolcall-guard',
        kind: 'GENERAL_RULE',
        reason: 'Fixes one fault of some models: a tool call written into the answer as plain text.',
    },
    {
        feature: 'skip-hooks',
        kind: 'OFF_SWITCH',
        reason: 'Takes protection away, so you pick each hook yourself and write its name by hand.',
    },
    {
        feature: 'secret-hint',
        kind: 'GENERAL_RULE',
        reason: 'Only gives advice and changes nothing in the project.',
    },
];
