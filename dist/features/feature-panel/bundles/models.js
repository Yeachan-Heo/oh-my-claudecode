export const bundles = [
    {
        id: 'other-providers',
        title: 'Claude Code on other model providers',
        summary: 'Run sessions and team workers on a provider account you set up. Needs a provider profile.',
        group: 'models',
        core: [
            {
                feature: 'provider-workers',
                onBecause: 'Your session text must go to the provider you choose.',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'provider-model-catalog',
                without: 'OMC does not look up how much text the provider\'s model can hold.',
            },
            {
                feature: 'provider-proxy',
                without: 'Models that need format translation do not start, and parallel requests are not queued.',
                startsOff: 'It is a local server that you start yourself and that runs until you stop it.',
            },
            {
                feature: 'provider-advisor-input',
                without: 'The advisor model sees only the question and the task, not the code.',
                startsOff: 'It sends the worker\'s changes, new files and named files to the advisor model.',
            },
            {
                feature: 'provider-rescue',
                mode: 'active',
                without: 'A worker can repeat the same failing check without asking for advice.',
                startsOff: 'It uses your Claude plan for advice and can refuse a worker\'s checks for good.',
            },
            {
                feature: 'provider-import',
                without: 'The import command refuses to run. The skill provider-add still works.',
                startsOff: 'You need it only when you run the import command yourself.',
            },
            {
                feature: 'kiro',
                without: 'Profiles with Kiro models are refused.',
                startsOff: 'It sends session content to Kiro; turn it on only for Kiro models.',
            },
            {
                feature: 'copilot-gateway',
                without: 'Provider workers cannot use GitHub Copilot models.',
                startsOff: 'It needs a Copilot login, sends content to GitHub and uses your premium requests.',
            },
            {
                feature: 'provider-translated-main',
                without: 'Your main session refuses models that do not use the Anthropic format.',
                startsOff: 'It lifts a safety check and needs the provider proxy running.',
            },
            {
                feature: 'vision-bridge',
                without: 'A provider model that cannot see images gets no description of them.',
                startsOff: 'It sends images to a vision model that may charge you.',
            },
            {
                feature: 'tools-offload',
                without: 'Claude reads long files and logs itself, and they fill the conversation.',
                startsOff: 'It sends file text to your provider, which bills each call.',
            },
            {
                feature: 'moa',
                without: 'A model cannot first collect advice from several other models.',
                startsOff: 'It sends the chat to several paid models and needs the provider proxy.',
            },
        ],
        uses: [],
        skills: [
            'provider-add',
            'models',
        ],
    },
    {
        id: 'account-pool',
        title: 'Several accounts in one pool',
        summary: 'Move to your next account when one reaches its limit. Needs a provider profile.',
        group: 'models',
        core: [
            {
                feature: 'account-pool',
                onBecause: 'Session requests must pass through the gateway so it can switch accounts.',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'provider-agent-roles',
                without: 'In provider-launch.cjs sessions, no helper agent is sent to an account kept for its role.',
                startsOff: 'Needs Local proxy for provider requests and a provider session; account launcher sessions do not use it.',
            },
            {
                feature: 'provider-outage-fallback',
                without: 'When the provider fails or the pool runs out, no second profile takes over.',
                startsOff: 'It needs a second profile, which then gets your data and may charge you.',
            },
        ],
        uses: [],
        skills: [
            'accounts',
        ],
    },
    {
        id: 'omx-interop',
        title: 'Talk to Codex teams (OMX) from SDK apps',
        summary: 'Give apps built on the Agent SDK tools to exchange messages with OMX. Not used by the plugin.',
        group: 'models',
        core: [
            {
                feature: 'interop-tools-enabled',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'interop-direct',
                without: 'Messages wait in a shared folder and do not go straight to an OMX worker.',
                startsOff: 'It lets your program write into the files of another program.',
            },
        ],
        uses: [],
        skills: [],
    },
    {
        id: 'jev-judgment',
        title: 'Outside model checks OMC\'s choices (Jev)',
        summary: 'Jev, an outside service, judges a few OMC decisions. Needs an API key and the decisions you pick.',
        group: 'models',
        core: [
            {
                feature: 'jev',
                onBecause: 'Nothing is sent until you name decisions. Only those you mark active can replace an OMC rule.',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'jev-onnx',
                without: 'OMC has no model on this computer to answer the questions; they go to the Jev service.',
                startsOff: 'It needs a downloaded model, a server you keep running and a changed address.',
            },
        ],
        uses: [],
        skills: [],
    },
    {
        id: 'second-opinion',
        title: 'Get a second opinion',
        summary: 'Have another AI model or a second Claude check your work. Each way sends content out and costs money.',
        group: 'models',
        core: [],
        choices: [
            {
                id: 'opinion-route',
                title: 'Who gives the opinion',
                pick: 'any',
                of: [
                    {
                        feature: 'advisor',
                        startsOff: 'It reviews by itself about every 20 minutes, costs money and can keep Claude from stopping once.',
                    },
                    {
                        feature: 'council',
                        startsOff: 'It sends your uncommitted changes to every model and makes about 10 paid calls per question.',
                    },
                    {
                        feature: 'copilot-cli',
                        startsOff: 'Each question goes to GitHub and uses one premium request.',
                    },
                ],
            },
        ],
        addons: [],
        uses: [],
        skills: [
            'ask',
            'council',
        ],
    },
    {
        id: 'agent-model-choice',
        title: 'Choose the model of each agent',
        summary: 'Set the model of each helper agent or outside worker. You write the names in a config file.',
        group: 'models',
        core: [],
        choices: [
            {
                id: 'model-target',
                title: 'Whose model you set',
                pick: 'any',
                of: [
                    {
                        feature: 'agent-models',
                    },
                    {
                        feature: 'external-models',
                    },
                ],
            },
        ],
        addons: [
            {
                feature: 'codex-discovery',
                without: 'A mistyped Codex model name shows up only when a worker fails.',
                startsOff: 'It needs the Codex program, signed in.',
            },
            {
                feature: 'routing-force-inherit',
                without: 'In editors using OMC through ACP, agents keep their own models unless OMC detects another provider.',
                startsOff: 'It needs the option Use Claude with OMC from your editor, and normal sessions change little.',
            },
        ],
        uses: [],
        skills: [
            'models',
        ],
    },
];
export const standalone = [
    {
        feature: 'model-overlay',
        kind: 'DEPRECATED',
        reason: 'Deprecated: the next major version removes it, so it is only for people who already use it.',
    },
    {
        feature: 'infer',
        kind: 'ONE_COMMAND',
        reason: 'One terminal command; it needs the program or key of each service you use.',
    },
    {
        feature: 'company-context',
        kind: 'OWN_SERVICE',
        reason: 'Needs a tool that your company runs and that you name in the config file.',
    },
];
