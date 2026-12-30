export const conflicts = [
    {
        a: 'trace-events',
        b: 'hook-timing',
        text: 'Both write to the same log of hook times, so you get no more data with both on.',
    },
    {
        a: 'homeassistant',
        b: 'tools-homeassistant',
        text: 'Both turn on the same tools, and removing them needs both turned off.',
    },
    {
        a: 'mail-trigger',
        b: 'channel-email',
        text: 'By default a mail the trigger accepts starts a separate run, and the open session does not get it.',
    },
    {
        a: 'headroom',
        b: 'account-pool',
        text: 'Both set the address of the Claude API; headroom does not start when it is already set.',
    },
    {
        a: 'headroom',
        b: 'provider-workers',
        text: 'Both set the Claude API address; only omc doctor headroom warns, when a provider shell is first on PATH.',
    },
    {
        a: 'rtk',
        b: 'bash-intercept',
        text: 'A command is changed only once: what Bash steering has rewritten is not passed to rtk.',
    },
    {
        a: 'rtk',
        b: 'tdd-guard',
        text: 'With the TDD guard on, rtk leaves test commands unchanged.',
    },
    {
        a: 'auto-update-silent',
        b: 'security-disable-auto-update',
        text: 'The security setting wins, so OMC does not update itself.',
    },
    {
        a: 'tools-research',
        b: 'security-python-sandbox',
        text: 'The notebook\'s Python tool is refused; python_repl still runs, but cannot import modules or read files.',
    },
    {
        a: 'team-pr-flow',
        b: 'teams-auto-merge',
        text: 'With both on, omc team refuses to start.',
    },
    {
        a: 'security-disable-project-skills',
        b: 'trust-project-skills',
        text: 'The limit wins, so OMC does not load the skills kept in the project.',
    },
    {
        a: 'security-disable-external-llm',
        b: 'council',
        text: 'The council does not start when one of its seats is not Claude.',
    },
    {
        a: 'security-disable-external-llm',
        b: 'team-custom-providers',
        text: 'Team workers that use a provider other than Claude do not start.',
    },
    {
        a: 'security-disable-external-llm',
        b: 'acp',
        text: 'Only the agent named claude can be started; every other coding agent is refused.',
    },
    {
        a: 'security-disable-remote-mcp',
        b: 'skill-mcp',
        text: 'Skill servers reached over http or sse are refused; those that run as a program still start.',
    },
    {
        a: 'auto-commit',
        b: 'auto-check',
        text: 'The changes of a turn can be committed even though the tests at its end have failed.',
    },
    {
        a: 'auto-commit',
        b: 'code-simplifier',
        text: 'The commit can come first, and then the simplifier finds no changed files and does nothing.',
    },
    {
        a: 'discipline',
        b: 'finalize',
        text: 'After Verify before saying done holds a turn, the finalize check lets the next stop pass with only a note.',
    },
    {
        a: 'subagent-stop-gate',
        b: 'verdict-gate',
        text: 'Both can send the same agent back, and it may first hear only about the missing VERDICT line.',
    },
    {
        a: 'skip-hooks',
        b: 'content-rules',
        text: 'Skipping context-guard-stop, pre-tool-use or post-tool-use also stops Your own text rules at that point.',
    },
    {
        a: 'security',
        b: 'council',
        text: 'Strict mode stops a council that has a seat other than Claude.',
    },
    {
        a: 'security',
        b: 'acp',
        text: 'Strict mode refuses every coding agent except the one named claude.',
    },
    {
        a: 'security',
        b: 'team-custom-providers',
        text: 'Strict mode refuses team workers that use a provider other than Claude.',
    },
    {
        a: 'security',
        b: 'tools-research',
        text: 'Strict mode refuses research_exec, so research runs cannot execute Python cells.',
    },
    {
        a: 'security',
        b: 'trust-project-skills',
        text: 'Strict mode wins, so OMC does not load the skills kept in the project.',
    },
    {
        a: 'security',
        b: 'skill-mcp',
        text: 'Strict mode refuses skill servers over http or sse, and every server declared by a project skill.',
    },
    {
        a: 'security',
        b: 'auto-update-silent',
        text: 'Strict mode wins, so no silent update runs.',
    },
];
