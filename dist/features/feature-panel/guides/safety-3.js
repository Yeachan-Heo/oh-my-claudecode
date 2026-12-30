export const guide = {
    bundles: {},
    features: {
        'skip-hooks': {
            does: 'One part of OMC goes quiet while the rest keeps working. A hook is a small program that Claude Code starts at fixed moments, for example before each tool call. You list the hooks to skip in OMC_SKIP_HOOKS, separated by commas.',
            when: 'One OMC hook gets in your way or seems faulty, and you want to go on working without it.',
            example: 'OMC_SKIP_HOOKS=context-guard-stop turns off the check of how full the conversation is when Claude stops.',
            after: 'Without pre-tool-use most checks OMC makes before a tool call are gone; without persistent-mode the ralph loop stops early. A name is not always the file name; look for OMC_SKIP_HOOKS in docs/HOOKS.md. Unknown names are ignored silently. Some hooks, such as git-guardrails, do not read this list.',
            with: [],
        },
        'secret-hint': {
            does: 'You are advised to add a secret scanner, a program that finds passwords and keys before they are committed. The advice appears when you run /oh-my-claudecode:omc-doctor or /oh-my-claudecode:deepinit in a git project that shows no sign of one.',
            when: 'You start a new repository and want to hear early that nothing there would catch a committed password.',
            example: 'In a project without a scanner, omc-doctor suggests detect-secrets or gitleaks and gives the links.',
            after: 'It is only advice: nothing is installed and no commit is stopped. OMC looks for six known scanners in the pre-commit, husky, lefthook and git hook files of the project. It does not see a scanner that runs only on GitHub, so the advice can appear although you have one.',
            with: [],
        },
    },
    options: {},
};
