export const guide = {
    bundles: {
        'verified-done': {
            does: 'When Claude says a task is done or fixed, a test, lint or type check must have passed after its last code edit. If none has, OMC holds the turn and sends Claude back to run one. Extras can ask for your own final commands or for a test edit before the code.',
            when: 'Claude tells you that everything works, and then you find the failing test yourself.',
            after: "It adds seven work rules to each session, such as plan first and get a helper agent's review; these and held turns use more tokens. Only a known command run alone counts, such as npm test or pytest. With only your own test script, each edit can cause up to three needless holds. Tests OMC runs at turn end do not count.",
            youNeed: 'OMC installed as a Claude Code plugin, and a project with a test, lint or type check command.',
        },
        'edit-checks': {
            does: 'Claude sees the lint errors of a file right after it edits it and can repair them while it works. If you also save a test command, the tests run when Claude wants to stop, and a failure sends it back. Extras format the files or tidy the code.',
            when: 'You keep asking Claude to repair lint errors or tests that its last change broke.',
            after: 'Nothing happens until /oh-my-claudecode:omc-setup has saved the lint or test command, once for each project. Tests can delay the end of a turn by up to two minutes and hold it three times in a row. Linters and tests run code from the project, so save only projects you trust.',
            youNeed: 'OMC installed as a Claude Code plugin, and a linter or tests in the project. Setup recognises eslint, ruff, golangci-lint, rubocop and npm test.',
        },
        'code-navigation': {
            does: 'Claude can ask where a function is, what calls it and which tests cover it, and it can print a map of the most used code. Your requests get hints to matching places, and text search results say which function each line is in.',
            when: 'The project is too large for Claude to read, and it keeps opening the wrong files.',
            after: 'Restart Claude Code to get the tools. The hints appear only for requests with an English word such as fix or add. Functions are known in JavaScript, TypeScript, Python, Go and Rust; other files are searched as text. No embedding service gets your code unless you add the search by meaning.',
            youNeed: 'A project in git, OMC installed as a Claude Code plugin, and the npm package @ast-grep/napi. Without that package only plain text is found.',
        },
        'careful-edits': {
            does: 'Claude gets a tool that edits several files in one call and writes nothing if any part does not fit. Each file it reads carries a short tag. If the file has changed since, an edit by line number is refused. A second tool applies patches and can undo them.',
            when: 'You or another session change files while Claude is working on them.',
            after: 'Claude keeps its own edit tools, which ignore the tag, and decides which to use. Edits made with the tools of this bundle are not linted by Check files after each edit, are not noticed by Verify before saying done and cannot be taken back with /rewind. Restart Claude Code to get the tools.',
            youNeed: 'OMC installed as a Claude Code plugin.',
        },
    },
    features: {
        discipline: {
            does: 'Claude cannot end its turn with "done" or "fixed" while its last code edit has no passing test, lint or type check after it. OMC sends it back to run one. Each session also starts with seven work rules, for example to plan first and to find the cause of a bug.',
            when: 'Claude reports that a bug is fixed, and you find out that it never ran the tests.',
            example: 'Claude edits a file and writes "Fixed". OMC holds the turn, Claude runs npm test, reads the result and then reports it.',
            after: 'The rules also ask for a review by a helper agent, which uses tokens. Only a known command run alone counts, such as npm test, pytest or eslint, not a pipe or your own script. After three holds for one edit the turn may end. Claims are read in English, Russian and Korean. Works only with the OMC plugin.',
            with: [
                { feature: 'auto-check', why: 'Its own lint and test runs do not count as a check here.' },
                { feature: 'fresh-test', why: 'While turns are held here, its note rarely appears.' },
            ],
        },
        'fresh-test': {
            does: 'When Claude says it has finished, you see a short note if code was edited after the last passing test, lint or type check. The note is for you. Claude is not stopped and does not have to run anything.',
            when: "You want to know that a result is unchecked, but you do not want OMC to hold Claude's turn.",
            example: 'The tests pass, Claude edits one more file and writes "Done". The note says that this last edit has no passing check.',
            after: 'The note comes once per edit. A check counts only when Claude runs one known command alone, such as npm test or cargo test. In mode shadow you see nothing; each claim is only written to a log. Claims are read in English, Russian and Korean. Works only with the OMC plugin.',
            with: [
                { feature: 'discipline', why: 'It holds the turn instead of telling you, so this note then rarely appears.' },
            ],
        },
        'drift-guard-question-exempt': {
            does: 'Some OMC checks react when Claude says the work is done. They look for words such as done or fixed, and by default also find them in questions. With this on, "Should this be fixed first?" is read as a question and the checks stay quiet.',
            when: 'Claude asks you whether something should be done, and OMC holds its turn as if it had said that it is.',
            after: 'A real claim that is worded as a question can now slip through. "Done, want me to push?" still counts as a claim. Only English changes: questions in Russian and Korean are skipped in any case. The final commands check of omc finalize already skips questions without this switch.',
            with: [
                { feature: 'discipline', why: 'It no longer holds a turn because of such a question.' },
                { feature: 'fresh-test', why: 'Its note no longer appears because of such a question.' },
            ],
        },
        finalize: {
            does: 'You list the commands that must pass before a task is finished, for example tests, lint and build. OMC records which of them passed for the current commit. If one is missing when Claude says it is done, the turn is held and Claude is told which one.',
            when: 'You merge only after the same full set of checks has passed on exactly that commit.',
            example: 'omc finalize init --yes saves commands from package.json, omc finalize require --session <id> arms the session, and omc finalize run runs them.',
            after: "It needs commands saved in .claude/omc.jsonc and an armed session; ultragoal, OMC's long-goal mode, needs no arming. Only omc finalize run records a pass; a new commit or uncommitted change voids it. Claims are read in English, Russian and Korean. The stop after a hold passes, as do all after three holds per commit.",
            with: [
                { feature: 'ci-evidence', why: 'Commands that already passed on GitHub need not run again here.' },
            ],
        },
        'ci-evidence': {
            does: 'omc finalize run normally runs all your final commands on this computer. With this on, it can accept a signed record that a GitHub run of the same commit passed. A command with the same name as a job in that run is marked as passed and does not run here.',
            when: 'The full test suite takes an hour, GitHub has already run it, and you do not want to wait for it again.',
            example: 'The job unit passed on GitHub. omc finalize run with --ci-evidence, --ci-bundle and --ci-public-key takes over that result and runs only your other commands.',
            after: 'Only names are compared: a job called unit stands in for your command unit even if it ran something else. You make the record with omc ci-evidence. That needs the program gh, a policy file, your own Ed25519 key and a successful push run at most 7 days old. Without the option --ci-evidence nothing changes.',
            with: [
                { feature: 'finalize', why: 'It holds a done claim until these results are complete.' },
            ],
        },
        'tdd-guard': {
            does: 'In test-driven development (TDD) you write a failing test before the code. With this on, Claude cannot change a source file until it has edited a test since the last passing test run. The strict modes also require that the test was run and failed.',
            when: 'You ask for tests first, and Claude writes the code and adds the tests afterwards.',
            example: 'Claude tries to edit src/cart.ts and is refused. It writes cart.test.ts, runs it, sees it fail and then changes cart.ts.',
            after: 'Modes 1 and strict start only when Claude itself calls the tdd skill, not when you type /tdd, and then last until the session ends, also for other work. Modes always and always-strict need no skill. Some shell writes get past the guard. Tests inside a Rust source file count as source. Works only with the OMC plugin.',
            with: [],
        },
        'auto-check': {
            does: 'After each edit Claude sees the errors that your linter, a program that points out mistakes in code, finds in that file. If you also save a test command, the tests run when Claude wants to stop, and a failure sends it back to repair the code.',
            when: 'Claude leaves lint errors or broken tests behind, and you notice them only after it has finished.',
            example: 'Claude removes a variable that is still used. eslint reports it, and Claude repairs the file before it goes on.',
            after: 'Only projects saved with /oh-my-claudecode:omc-setup are checked, and those are checked even while this switch is not set. Tests can hold a turn three times in a row and delay its end by up to two minutes; slower tests give no result. Files changed through the shell are not linted. Works only with the OMC plugin.',
            with: [
                { feature: 'formatter', why: 'It formats the file first, so the lint reads the final text.' },
                { feature: 'discipline', why: 'It still wants Claude to run a check itself; these runs do not count.' },
            ],
        },
        formatter: {
            does: 'Files that Claude edits get the usual layout of spaces, line breaks and quotes. OMC picks a program for the file type, such as prettier for JavaScript, gofmt for Go or rustfmt for Rust, and runs it right after the edit. Claude is told when this changed the file.',
            when: 'Your commits contain layout changes because Claude does not format code the way your project does.',
            after: 'The whole file is rewritten, so old layout problems in it change too. Prettier must be installed in the project; ruff, rubocop and shfmt also need a settings file there. Some formatters run code from the project, so use this only where you trust it. A formatter gets 2 seconds per edit. Works only with the OMC plugin.',
            with: [
                { feature: 'auto-check', why: 'Its lint then reads the formatted file.' },
            ],
        },
        'code-simplifier': {
            does: 'At the end of a turn OMC lists code files with uncommitted changes and asks Claude to give them to a helper agent, the code-simplifier. The agent makes the code shorter and clearer and is told not to change what it does.',
            when: "Claude's code works but is long and repeats itself, and you ask for a cleanup each time.",
            after: 'Each pass uses tokens and may also edit changes you made yourself. While code files stay uncommitted, it asks again at the end of every turn, for up to 10 files. New files that git does not track yet are skipped. By default it covers JavaScript, TypeScript, Python, Go and Rust. OMC does not test the result.',
            with: [
                { feature: 'auto-check', why: 'With a test command saved, your tests run after the tidying.' },
            ],
        },
        'tools-code': {
            does: 'Claude can ask where a function is, what calls it, what a change would affect and which tests belong to it. OMC answers from an index of the functions and classes in the project, so Claude does not have to open file after file.',
            when: 'In a large project Claude searches by text, opens many files and still misses a place that uses the function.',
            example: 'Ask Claude what breaks if you change parseConfig. It gets the functions that call it and the files that mention it.',
            after: 'The tools appear after you restart Claude Code and work only in a git project. Functions are known in JavaScript, TypeScript, Python, Go and Rust; other files are searched as text. Without the npm package @ast-grep/napi everything is text only. Calls are matched by name, so two functions with one name can be mixed up.',
            with: [
                { feature: 'semantic-index', why: 'With it, the search can also look for meaning, not only for words.' },
            ],
        },
        'code-pointers': {
            does: 'When you ask for a change, OMC looks for functions and classes whose names match your words. It adds up to three of them, with file and line numbers, to the request, so Claude can look there first instead of searching.',
            when: 'You write "fix the login timeout" without a file name, and Claude spends the first minutes looking for the code.',
            after: 'It needs a git project, the npm package @ast-grep/napi and an English action word in the request, such as fix, add or change. Nothing is added when the two best matches are about equal, the search takes over 2.5 seconds or the project has over 20,000 files. Works only with the OMC plugin.',
            with: [
                { feature: 'tools-code', why: 'Claude can then ask what calls the function it was pointed to.' },
            ],
        },
        'repo-map': {
            does: 'Claude gets the tool repo_map. It lists the functions and classes of a folder with their files and lines, and puts those that other files use most at the top. Claude can see how a project is built without opening every file.',
            when: 'Claude starts in a project it does not know and has to find out which files matter.',
            after: 'You see the tool after a restart of Claude Code, and Claude decides when to call it. A map has about 1,000 tokens unless Claude asks for more, and at most 1,000 source files are read. It covers JavaScript, TypeScript, Python, Go and Rust and needs the npm package @ast-grep/napi.',
            with: [],
        },
        'grep-context': {
            does: 'A text search shows only the line that matches. With this on, Claude also reads which function, method or class the line is in and where that begins and ends, so it can often pick the right result without opening the file.',
            when: 'A search for a common word returns dozens of lines, and Claude opens one file after another to see what they are.',
            after: 'Only the first 40 lines of a search get names, and only if the search prints line numbers. Repeating it within 10 minutes adds none. It knows JavaScript, TypeScript, Python, Go, Rust and Java and needs the npm package @ast-grep/napi; omc doctor grep-context shows what is missing. Works only with the OMC plugin.',
            with: [],
        },
        'grouped-output': {
            does: "OMC's structure search (ast_grep) and its language server tools list matches from many files. With this on, each file name stands once as a heading with its matches below, so Claude reads the same matches in fewer tokens.",
            when: 'Claude looks up every use of a function, and the same long file path is repeated for each match.',
            after: 'No match is left out. The normal text search of Claude Code looks the same as before, and so do the answers of Code search and structure. Restart Claude Code after you switch it.',
            with: [],
        },
        'semantic-index': {
            does: 'Claude gets the tool semantic_search, which takes a description in plain words. For this, OMC cuts the project files into pieces and has an embedding model, a model that turns text into comparable numbers, make an index of them.',
            when: 'You ask where users are blocked after too many wrong passwords, and the code calls it throttling.',
            after: 'With a remote service, your project text and each search go to it, and it may charge you; keys OMC recognises are hidden first. By default you need Ollama, a program on your computer, with an embedding model in it. Set OMC_SEMANTIC_MODEL to its name and restart Claude Code. Session starts update the index.',
            with: [
                { feature: 'tools-code', why: 'Its search can then use this index too.' },
            ],
        },
        'tools-codegraph': {
            does: 'CodeGraph is a separate program that keeps a map of which code calls which. Claude gets one tool to ask it: find a name, list what calls it or what it calls, estimate what a change affects, or collect code for a question.',
            when: 'You already use CodeGraph and want Claude to work with the same map.',
            after: 'Install it with npm i -g @colbymchenry/codegraph and run codegraph init in the project; OMC never builds the map for you. On Windows the npm version does not work, you need a codegraph.exe. An answer may take up to 60 seconds. Restart Claude Code to get the tool.',
            with: [
                { feature: 'tools-code', why: 'It answers similar questions without a separate program.' },
            ],
        },
        'lsp-daemon': {
            does: "A language server is the program that tells an editor where a function is defined and which lines have errors. OMC's tools normally start their own in each session. With this on, one background process runs them for all your sessions.",
            when: 'You keep several sessions open in a large project, and each one loads the same language server into memory.',
            after: 'The background process stops 30 minutes after the last session has left it. Sessions with a different PATH or other language server settings get a separate one. If it cannot be reached, a session starts its own servers as before. Language servers are not installed for you. Restart Claude Code after you switch it.',
            with: [],
        },
        'tools-edit': {
            does: 'With the tool edit_file, one call can change several files, delete them or move them. All parts are checked before anything is written, so one wrong part leaves every file as it was. Claude names the place by the old text or by line number.',
            when: 'Claude renames something in eight files and stops half way because one of the edits did not fit.',
            after: 'Edits by line number need File tags for edits by line. /rewind cannot undo edit_file changes, and Check files after each edit and Verify before saying done do not notice them. Claude keeps its own edit tools. Files outside the project are refused. Restart Claude Code to get the tool.',
            with: [
                { feature: 'hashline', why: 'Adds the file tag that edits by line number need.' },
            ],
        },
        hashline: {
            does: 'When Claude reads a file, it also gets the path with a four-character tag made from the content. The tool edit_file asks for this tag in edits by line number. If the file has changed since, the edit is refused and Claude sees the current lines.',
            when: 'You change a file while Claude works on it, and its edit would land on the wrong lines.',
            after: 'On its own the tag does nothing: only edit_file checks it, not the edit tools of Claude Code. Files over 4 MB and files with a very long path get no tag, and neither do files read through the shell. Works only with the OMC plugin.',
            with: [
                { feature: 'tools-edit', why: 'It is the tool that checks the tag.' },
            ],
        },
        'tools-patch': {
            does: 'Claude gets two tools. apply_patch adds, changes, deletes and moves files as one patch and writes nothing if any part does not fit. apply_patch_undo puts the files back as they were before that patch.',
            when: 'Claude tries out a change across many files, and you may want to drop all of it at once.',
            example: 'Tell Claude to undo the patch. The changed files return to their old text, and the files it added are removed.',
            after: 'Undo works for the newest 50 patches and refuses if one of the files was changed later. /rewind in Claude Code does not take these changes back. The edits are not linted by Check files after each edit and not noticed by Verify before saying done. Restart Claude Code to get the tools.',
            with: [],
        },
    },
    options: {
        OMC_TDD_GUARD_MODEL: 'After Claude calls the tdd skill, a separate Claude call judges each edit and by default refuses one with no failing test run first (instructions.md changes the rule). Costs up to 20 s per edit; a failed call passes. Needs a Claude login.',
        OMC_TDD_GUARD_HARDEN: "Turn it on if Claude tries to get past the TDD guard by editing the guard's own files. Claude can still read them, and you can edit them outside Claude. It stops mistakes, not every trick: a script can still write there.",
        OMC_CODE_POINTERS_AGENTS: 'For work where Claude hands tasks to helper agents: each task can get up to three matching places in the code. Needs a git project and @ast-grep/napi. Works even if hints for your own requests are off. Nothing in permission mode auto.',
        OMC_REPO_MAP_START: 'Turn it on if Claude should know the project from the start. It adds about 1,000 tokens to every session. Needs a git project and @ast-grep/napi. The map is built in the background, so the first session may have none. Plugin only.',
        OMC_GREP_GRAPH: 'For people who already use the separate program CodeGraph with an index in the project. It works only together with the function names in search results. Files changed after the index was made get no callers.',
    },
};
