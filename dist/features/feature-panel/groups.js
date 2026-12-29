/** The twelve groups of the panel, in the order the screen and the setup show them. */
export const GROUPS = Object.freeze([
    {
        id: 'memory',
        title: 'Memory and knowledge',
        description: 'Memory capture and recall, the wiki, the knowledge base and project registers.',
    },
    {
        id: 'messages',
        title: 'Messages and notifications',
        description: 'Chat platforms, notifications, replies, relays and the presence gate.',
    },
    {
        id: 'browser',
        title: 'Browser, media and tools',
        description: 'Browser and mobile control, voice and media, and the optional tool groups.',
    },
    {
        id: 'teams',
        title: 'Teams and agents',
        description: 'Agent teams, delegation, councils, batches and the gates on subagents.',
    },
    {
        id: 'planning',
        title: 'Planning and tasks',
        description: 'Plans, task lists, planning guards and the research gate.',
    },
    {
        id: 'long-running',
        title: 'Long-running work',
        description: 'Ralph loops, cron, keep-awake, ultragoal, graphs and event watching.',
    },
    {
        id: 'safety',
        title: 'Safety and privacy',
        description: 'Git guardrails, tool policies, secrets, sandboxing and output redaction.',
    },
    {
        id: 'code',
        title: 'Code and skills',
        description: 'Automatic lint and tests, formatting, code navigation and skill curation.',
    },
    {
        id: 'git',
        title: 'Git and pull requests',
        description: 'Automatic commits, pull request watching, review and CI evidence.',
    },
    {
        id: 'cost',
        title: 'Cost and context',
        description: 'Budget enforcement, output compression, context size and quota waits.',
    },
    {
        id: 'models',
        title: 'Models and providers',
        description: 'Advisors, provider catalogs, model overlays and external model interop.',
    },
    {
        id: 'sessions',
        title: 'Sessions and diagnostics',
        description: 'Checkpoints, session recovery, archives, event ledgers and hook timing.',
    },
]);
