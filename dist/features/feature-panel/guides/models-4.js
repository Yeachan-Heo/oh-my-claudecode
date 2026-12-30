export const guide = {
    bundles: {},
    features: {
        'jev-onnx': {
            does: 'Keeps Jev\'s questions on this computer: a small server answers them, so excerpts of your session do not go to the Jev service. It uses a downloaded model that can only pick between given answers. OMC_JEV_ENDPOINT must hold its address.',
            when: "You want to try Jev's judgments without sending text to the Jev service, or you have no Jev API key.",
            example: 'Run omc jev-onnx serve in one terminal. In another, start Claude with OMC_JEV=context-pruning and OMC_JEV_ENDPOINT=http://127.0.0.1:8768/v1/systemone: answers are only logged.',
            after: 'The switch only permits the server. In the same project, first run omc jev-onnx install-runtime and omc jev-onnx download gliclass-edge-v3.0 (about 130 MB), then keep serve running. For text over about 1,500 characters OMC\'s rule decides. In one small test this model did no better than one fixed answer.',
            with: [
                { feature: 'jev', why: 'Asks the questions. Without it the server has nothing to answer.' },
            ],
        },
    },
    options: {
        OMC_JEV_MODEL_ROUTING_FABLE: 'With model-routing, adds fable, a model that costs more than opus, to the answers Jev may give; in active mode agents then run on it. For exceptionally hard work. An experiment: when Jev should choose it has not been measured.',
        OMC_JEV_MODEL_ROUTING_MARKER: 'For single exceptions: an agent\'s task that starts with a line such as "use opus high" runs with that model and effort, whatever Jev says. Works without Jev too. Effort max is not accepted; "use fable" costs more than opus.',
        OMC_JEV_POINTER_EXPAND: 'With model-routing, when a short agent task names a .md file by a full path starting with /, Jev also gets the start of that file. Allow folders in OMC_JEV_POINTER_EXPAND_DIRS or with "Include the working folder"; otherwise none is read.',
        OMC_JEV_POINTER_EXPAND_CWD: 'Saves you a list of folders: Markdown files in the folder where the session works may go to Jev. If that is your whole home folder, it does not count. Needs "Send referenced Markdown to Jev".',
        OMC_JEV_CRITICAL_THRESHOLD_ONLY: 'With context-pruning:active, Jev can give the strongest "conversation almost full" warning early. This option keeps it for the real limit, 90% by default; before that Claude gets the milder one. For people who find it too early.',
        OMC_JEV_LOOP_WARNING: 'Works without Jev. Warns Claude when the same call brings the same result three times in a row, or a short cycle of calls repeats. It blocks nothing. For calls that fail, "Repeated failure nudges" is already on.',
        OMC_JEV_SIMPLIFIER_APPLY: 'For people who get the reminder to simplify changed files too often: it is skipped when Jev doubts it is worth it. Needs "Tidy changed code at the end of a turn" and simplifier-trigger:active in OMC_JEV. Each stop then waits for Jev.',
        OMC_JEV_SESSION_MODE: 'Only for sessions started with scripts/jev-session.mjs. With active, Jev picks their model and effort; with shadow, its choice is only logged. Both send the task brief to Jev, even when OMC_JEV names no decision. OMC_JEV=off always wins.',
        OMC_JEV_SESSION_PROVIDER: 'Adds the provider, for example claude, to each line of sessions.jsonl, the log of sessions started with scripts/jev-session.mjs. For people who start them through several providers.',
        OMC_JEV_HANDOFF: 'Works without Jev. From a 20 MiB session record Claude is told to hand over to a new session; once it takes over, the old one can use no tool. Above 25 MiB an ultragoal session can only hand over. You supply the jev-session command.',
        OMC_JEV_HANDOFF_STRICT: 'Tightens the last stage of "Large-session handoff". Joined commands are refused either way; this also refuses extra arguments, wildcards, $ variables and a look-alike program. For unattended runs.',
        OMC_JEV_PROGRESS_SINGULAR_TESTS: 'Only matters with "Let a stuck ultragoal stop" or "Push for finished pieces of work" on. For test programs that print "1 test passed": without this, OMC misses that line, so a run with one test can look like no progress.',
    },
};
