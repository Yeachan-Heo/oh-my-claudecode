export const guide = {
    bundles: {},
    features: {
        'prompt-prerequisites': {
            does: 'Claude is reminded of the files it should read before it changes anything. The list comes from your prompt when it starts ralph or autopilot, OMC\'s modes for long work without you. The reminder appears when Claude edits a file or starts an agent too early.',
            when: 'Your long prompt names the design notes to read, and Claude starts to edit before it has opened them.',
            example: 'Write docs/design.md under the heading # CONTEXT. If Claude edits code before reading it, the reminder names that file.',
            after: 'Only text under a heading CONTEXT, MEMORY, SKILLS or VERIFY-FIRST counts. A path needs a slash: README.md is ignored, ./README.md works. Claude is only reminded; with OMC_HOOK_DISPATCHER=off the first three early calls are refused. It needs OMC installed as a plugin.',
            with: [],
        },
        'ask-contract': {
            does: 'You get clear questions with distinct choices. When Claude opens a question window with an empty question, an empty or repeated choice, or a choice such as "Other", OMC refuses it before you see it and tells Claude what to correct.',
            when: 'Claude offers the same choice twice, or an "Other" next to the one the window already has.',
            example: 'Claude offers Yes, No and Other. The question is refused, because the window adds its own Other line, and Claude can ask again with Yes and No.',
            after: 'Only questions in the question window are checked, not those Claude writes as plain text. During deep-interview, OMC\'s interview before planning, a window may hold only one question unless that interview allows several, and its saved state must be complete. It needs OMC installed as a plugin.',
            with: [],
        },
        refine: {
            does: 'A plan, text or code file gets better in rounds, and you see scores for each one. Claude changes the weakest point on a copy, then two AI models score the copy without knowing the earlier result. A copy is kept only if the lower of the two scores has risen.',
            when: 'A plan or proposal matters enough that you want more than one model to check it before you send it out.',
            example: 'Run /oh-my-claudecode:refine plan.md. With this switch on, the skill uses omc refine and its two judges; without it, one Claude agent scores.',
            after: 'The whole file goes to both providers, and every score uses paid or subscription calls. By default a run ends after 14 of them, 5 rounds or 30 minutes. Your file is never overwritten; you apply the best copy yourself. It needs the programs claude and codex; gemini can replace one of them.',
            with: [],
        },
    },
    options: {
        OMC_PROMPT_PREREQUISITES_SKIP_FENCES: 'Turn it on if your prompts quote Markdown in code blocks (text between ``` lines) and Claude is told to read files named only there. If a block is never closed, every heading after it is ignored too.',
        OMC_PROMPT_PREREQUISITES_SLASH_COMMANDS: 'Most people can leave it off: /ralph is ignored anyway unless a file of that name lies at the top of the disk. Turn it on only if such a file exists there. A real file such as /Makefile is then not listed either.',
    },
};
