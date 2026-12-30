export const guide = {
    bundles: {
        'lean-reading': {
            does: 'Large files and repeated reads take up less of the conversation. The first full read of a file over 45,000 bytes or 1,500 lines gets a warning; more full reads of that file are refused. A large source file is shown as an outline instead. Unchanged lines are not given twice.',
            when: 'Long sessions fill up quickly because Claude keeps loading whole files to look at a few lines.',
            after: 'On by default: the limit on large files, and leaving out rule files Claude Code already loaded. This bundle adds Show large source files as an outline and Skip repeat reads of unchanged files. A refused repeat passes when asked again. In WSL or Claude Code\'s auto mode there is no outline, only warnings and refusals.',
            youNeed: 'OMC as a Claude Code plugin. The outline (JavaScript, TypeScript, Python) needs the npm package @ast-grep/napi in the plugin\'s node_modules folder; without it you get only warnings and refusals.',
        },
        'skill-library': {
            does: 'A skill is a set of instructions that Claude can load. Skills that come with OMC stay off when you put them on a list. Learned skills (saved from your own work) with loose, "fuzzy" matching no longer start because a short word is part of a trigger.',
            when: 'Claude starts skills you never use, or a saved skill joins in when your message is about something else.',
            after: 'No skill is off until you name it, for example with omc skills disable tdd. The stricter match changes only learned skills marked matching: fuzzy. Off at first: Archive unused skills and lock others, and Improve skills from past sessions, which pays a model to rewrite the skills of a project.',
            youNeed: 'OMC installed as a Claude Code plugin. Without it the off list and skill locks still work, but the stricter match and the automatic runs do not.',
        },
        'project-extensions': {
            does: 'Claude can use tools that are not part of OMC. They come from a server that one of your skills names, or from small tool files that you write yourself. You pick one of the two or both.',
            when: 'You have a script or a service that Claude should call as a tool, without changing OMC.',
            after: "Tool files and local servers run with your rights; web servers get what Claude sends. Tools and servers a project names are refused unless you turn on Run programs named by the project. OMC's next major version drops tool files; for new tools use an MCP server (claude mcp add). Restart Claude Code to get the tools.",
            youNeed: 'A skill whose SKILL.md file names a server, or a tool file that you wrote.',
        },
    },
    features: {
        'read-budget': {
            does: 'Claude learns to read a large file in parts. Its first full read goes through with a warning, and later ones are refused. Large means over 45,000 bytes or 1,500 lines. Claude Code cuts off very long reads, so Claude could otherwise miss the end of the file without noticing.',
            when: 'Claude loads a whole log or a huge source file to look at one function.',
            example: 'Claude opens a file of 4,000 lines in full twice. The second read is refused, and Claude asks for lines 900 to 1,000 instead.',
            after: 'On by default. After a warning, full reads of that file are refused for six hours, also in other sessions of the project. Reads of chosen lines, small files and images pass. In the shell only a plain cat of one file is checked. List files to read whole in context.readBudget.allowPaths. Works only with the OMC plugin.',
            with: [
                { feature: 'read-skeleton', why: 'Shows a large source file as an outline instead of refusing it.' },
                { feature: 'bash-intercept', why: 'Its rule cat also stops head and tail on a single file.' },
            ],
        },
        'read-skeleton': {
            does: 'A full read of a large source file gives Claude the same file with long function bodies taken out. Imports, names and parameters stay. Each gap says which lines to read to see the missing body, so Claude opens only the parts it needs.',
            when: 'Claude has to find its way around a file of 3,000 lines before it changes one function in it.',
            after: 'It does nothing in WSL, in the permission mode auto, when a company manages your Claude Code settings, or when one of your rules against reading files could cover the file. Only JavaScript, TypeScript and Python files inside the project get an outline. Needs the npm package @ast-grep/napi and the OMC plugin.',
            with: [
                { feature: 'read-budget', why: 'Required: it decides which files are large.' },
            ],
        },
        'read-dedup': {
            does: 'If Claude asks again for lines of a file that has not changed since it read them, the read is refused and Claude is told to use them. When it no longer has them, it repeats the same request and is let through. The limit on large files still applies.',
            when: 'Claude opens the same configuration file again and again, and every copy takes up space in the conversation.',
            after: 'After a full read, a read of single lines is refused once as well. OMC forgets what was read when the conversation is compacted, cleared or resumed. Each helper agent has its own record. PDFs, images, notebooks and the memory files of Claude Code are never refused. Works only with the OMC plugin.',
            with: [],
        },
        'rules-injector': {
            does: 'Rule files, for example in .claude/rules, hold instructions for certain files. When Claude reads or edits a file, OMC adds the rules that fit it. With this on, OMC leaves out a rule file or an AGENTS.md that Claude Code has already loaded by itself.',
            when: 'Your project keeps rules in .claude/rules, and the same text shows up twice in the conversation.',
            after: 'On by default. If you turn it off, the copies come back and use more tokens. A rule that Claude Code loads only after OMC has added it can still appear twice. Rules that Claude Code did not load, for example from .cursor/rules, are added as before. Works only with the OMC plugin.',
            with: [],
        },
        'bash-intercept': {
            does: 'Claude has its own tools to read, edit and search files, but often uses shell commands for that. You choose rules by name. The rules cat, sed and search refuse such a command and name the right tool. Rules tail, tail-strip and head rewrite commands that end in | tail or | head.',
            when: 'Claude changes files with sed -i in the shell, and you want edits that Claude Code shows as edits.',
            example: 'Set OMC_BASH_INTERCEPT=cat,sed,tail. Claude tries sed -i on a file, the command is refused, and it uses the Edit tool.',
            after: 'You write the rule names into OMC_BASH_INTERCEPT; empty means off. In permission mode auto, tail, tail-strip and head do nothing. With tail, cmd | tail reports a failing cmd. tail-strip and head show more output, using more tokens. Use search only if the session has Grep and Glob. Works only with the OMC plugin.',
            with: [
                { feature: 'rtk', why: 'It skips a command that a rule here has already changed.' },
            ],
        },
        'skill-states': {
            does: 'Skills that you do not want stay off. You name them with omc skills disable, for yourself or for one project. Claude can then no longer start them, words in your message do not start them, and typing their command gives a refusal.',
            when: 'OMC brings many skills, and Claude keeps starting one that does not fit the way you work.',
            example: 'Run omc skills disable tdd --scope project. In this project /oh-my-claudecode:tdd is now refused.',
            after: 'The lists have no effect while this is off. A skill disabled in your list or in the list of the project stays off. The skills cancel, skill, omc-setup and omc-doctor cannot be disabled. omc skills list shows the state of each one. If a settings file contains broken JSON, its list is ignored and those skills work again.',
            with: [],
        },
        'skill-strict-fuzzy': {
            does: 'A learned skill is a saved instruction that OMC adds when your message contains its trigger words. With fuzzy matching, a word also counts when it is only a part of the trigger, even the word a. With this on, short parts no longer count.',
            when: 'A learned skill joins in although your message has nothing to do with it.',
            example: 'A skill has the trigger database. Without this, the word a in your message can start it. With this on, the word data still does.',
            after: 'It changes only skills with the line matching: fuzzy in their file; all others match as before. A word that is spelled almost like the trigger still counts. Works only with the OMC plugin.',
            with: [],
        },
        'skill-curator': {
            does: 'OMC counts how often it adds each of your learned skills. At most once a week it moves those that were not used for 30 days to an archive; nothing is deleted. With omc skill-curator lock <name> you protect a skill from edits by Claude and from the archive.',
            when: 'Your collection of learned skills has grown for months, and nobody knows which ones are still used.',
            example: 'omc skill-curator status shows what would be archived. omc skill-curator restore <name> brings a skill back.',
            after: 'A skill that Claude Code starts by itself is not counted and can be archived although you use it; omc skill-curator pin <name> prevents that. Skills you wrote by hand and skills of a project are only listed. A lock does not stop shell commands. Weekly archiving needs the OMC plugin and no other open session.',
            with: [
                { feature: 'tuner', why: 'It rewrites the skills of a project; this one tidies your personal ones.' },
            ],
        },
        tuner: {
            does: 'Once a day the Claude model Haiku reads parts of your past sessions. It rewrites the learned skills of the project that were used, and suggests a new wording for a project rule saved with OMC that you have corrected since. omc tune review lists the suggestions.',
            when: 'You correct Claude on the same point every week, although a skill of the project should cover it.',
            example: 'Run omc tune on in the project. If a rewritten skill is worse, omc tune revert <skill> brings the old text back.',
            after: 'Calls send session text to Claude on your account: by default up to 10 a day for skills, 10 for rules (OMC_TUNER_DAILY_CALLS). Skills change without asking. A suggested rule replaces yours until you run omc tune confirm or reject. Daily runs need the plugin and start with a session, after 30 minutes without one.',
            with: [],
        },
        'skill-mcp': {
            does: 'Some skills name an MCP server, a program or web service that offers tools to Claude. With this on, Claude can list the tools of such a server and call them. The server starts at the first call and closes after five minutes without one.',
            when: 'You wrote a skill about your documentation, and it should look up pages through a server.',
            after: 'A local server runs as a program with your rights. A server on the web receives what Claude sends in each call; if it asks for a login, Claude gives you the address, and the login token is saved on this computer. Servers from skills of the project are refused by default. Restart Claude Code to get the tools.',
            with: [
                { feature: 'trust-project-tools', why: 'Also allows the servers that skills of the project name.' },
                { feature: 'security-disable-remote-mcp', why: 'Refuses every skill server that is on the web.' },
            ],
        },
        'tools-custom': {
            does: 'You write a small tool as a file, and Claude can call it like a built-in one. A .json file describes a shell command and its parameters, a .mjs file holds JavaScript. OMC reads them from ~/.config/omc/tools (on macOS and Windows ~/.omc/tools) and from OMC_CUSTOM_TOOLS_PATHS.',
            when: 'Your team has a script that Claude should always call with the same parameters.',
            example: 'A file count_chars.json with a name, a description, a command and the parameter WORD gives Claude the tool count_chars.',
            after: 'Deprecated: removed in the next major version of OMC; use claude mcp add instead. Code runs with your rights, 60 seconds per call at most. A .json command that itself deletes or writes files, or changes git, is left out. .json files fail on Windows. Bad files are skipped silently. Restart Claude Code.',
            with: [
                { feature: 'trust-project-tools', why: 'Also loads the tools from the folder .omc/tools of the project.' },
            ],
        },
        'trust-project-tools': {
            does: 'Files in a project can name programs: other coding agents, custom tools and servers for skills. OMC refuses them, because the author of the project chose them and not you. With this on, OMC starts them or connects to them.',
            when: 'Your team wrote the project, and its own tools should work without a copy in your user folder.',
            after: 'It holds for every project you open, so a repository you cloned from a stranger can then run code on your computer. A server on the web receives what Claude sends it. Nothing changes unless skill servers, custom tools or other coding agents (ACP) are on too.',
            with: [
                { feature: 'skill-mcp', why: 'Then servers named by skills of the project can start.' },
                { feature: 'tools-custom', why: 'Then tool files kept in the project are loaded.' },
                { feature: 'trust-project-skills', why: 'Must stay on for the servers of project skills.' },
            ],
        },
        'trust-project-skills': {
            does: 'OMC also looks for learned skills in the project, in the folders .omc/skills and .agents/skills. When your message contains the trigger words of such a skill, Claude gets its text. With this off, only skills from your user folders are added.',
            when: 'Your team shares skills in the repository. Turn it off before you work in a repository you do not trust.',
            after: 'On by default, so a cloned repository can give Claude instructions. When off, the tools of OMC still list project skills, but their MCP servers are refused, also for skills in .claude/skills, which Claude Code itself still loads. Works only with the OMC plugin.',
            with: [
                { feature: 'security-disable-project-skills', why: 'It wins: project skills are then neither used nor listed.' },
            ],
        },
        instructions: {
            does: 'OMC can remember rules for a project on your computer. This command writes the important ones into AGENTS.md or CLAUDE.md, the files that tell Claude and other agents how to work in the project, and opens a pull request for review.',
            when: 'You have saved a rule such as "always use pnpm, never npm", and the whole team should have it.',
            example: 'omc instructions plan shows which lines would change. omc instructions propose opens the pull request.',
            after: 'Everyone who can read the repository then sees the rules. Only rules with high priority and notes you wrote by hand are used. To reject a rule, delete its line in the pull request. You need project memory with such rules, a git remote named origin, and the program gh, logged in with the right to push.',
            with: [],
        },
        adapt: {
            does: 'The command omc adapt shows how OMC is connected to Herdr or OpenClaw, two separate programs that can receive news from your sessions. You see whether the connection is on and which settings were found. With doctor you get a list of checks.',
            when: 'You turned on the connection to Herdr, its window stays empty, and you look for the reason.',
            example: 'omc adapt herdr doctor shows, among others, whether you are in a Herdr window and whether OMC_HERDR_BRIDGE=1 is set.',
            after: 'It only reads and sends nothing to the two programs, so good results do not prove that messages arrive. While it is off, the command stops and names the setting OMC_ADAPT=1.',
            with: [
                { feature: 'herdr-bridge', why: 'The connection to Herdr that this command checks.' },
                { feature: 'openclaw', why: 'The connection to OpenClaw that this command checks.' },
            ],
        },
        'temp-cleanup': {
            does: 'Claude often leaves small test files in the temporary folder of the system. In the mode track, OMC writes down which ones and deletes nothing. In the mode clean, it deletes test files at the end of the session and other temporary files after seven days.',
            when: 'Your temporary folder is full of files such as test_fix.py and tmp_result.txt from old sessions.',
            example: 'omc tmp dry-run shows what would be deleted, omc tmp clean deletes it, and omc tmp forget <path> keeps a file.',
            after: 'Only new files with names such as test_*, *.test.*, tmp_*, *.tmp or scratch_* count. Shell-made files are missed, except mktemp files with such names. Files in the project or in Claude\'s own scratch folder are never listed. A file changed by something else is kept. Works only with the OMC plugin.',
            with: [],
        },
        'alias-resolver': {
            does: 'OMC keeps a count of the workflow commands you type, such as /oh-my-claudecode:ralplan, and of their short or old names. It is meant for people who develop OMC, to see whether an old name is still typed.',
            when: 'You work on OMC itself and want to know which of its commands are typed in a project.',
            after: 'You see no message, and no command works differently. The counts stay on your computer in the folder .omc/state, with the time and the session of each use. OMC_WORKFLOW_REGISTRY=1 starts the count too. Works only with the OMC plugin.',
            with: [],
        },
        annotate: {
            does: 'You write remarks in a text file, each with the number of the line it is about. OMC joins them with the quoted lines, and Claude answers every remark with apply, skip or ask and a short reason. It also works for the last reply of Claude.',
            when: 'Claude wrote a long plan, and you have ten remarks about ten different lines.',
            example: 'Write "@12: too vague" in notes.txt, then type /oh-my-claudecode:annotate plan.md notes.txt.',
            after: 'Claude changes no file until you ask for it. Each remark starts with @, the line number and a colon, or with @*: when it is about the whole text. Paths must not contain spaces. The skill needs the command omc on your PATH.',
            with: [],
        },
        'tools-binary': {
            does: 'Claude can look inside a compiled program when there is no source code. Ghidra, a free program for this work, turns the machine code back into readable code. Claude lists functions and texts, reads single functions, and can rename them or add comments.',
            when: 'You have an old program without its source and must find out how it reads its data file.',
            example: 'Ask Claude what the function main does in firmware.bin. It opens the file in Ghidra and reads the function.',
            after: 'Claude can also run any Python code inside Ghidra with your rights. Renames and comments leave the file unchanged. You need Ghidra with GHIDRA_INSTALL_DIR set, JDK 17 or later and pyghidra for python3; omc doctor binary looks for all three. A large file can take minutes to open. Restart Claude Code to get the tools.',
            with: [],
        },
        'tools-debug': {
            does: 'With a debugger Claude can stop your program at a chosen line, go on step by step, and read the variables and the chain of calls. It can also connect to a program that is already running.',
            when: 'A function returns a wrong value in one rare case, and extra print lines have not shown why.',
            example: 'Ask Claude to stop in parse_date and show the variables. It starts the script, stops there and reads them.',
            after: 'Claude can also change the memory of the running program. JavaScript and TypeScript do not work. You need a debugger: debugpy for Python, dlv for Go, and gdb 14, lldb-dap or codelldb for C, C++ and Rust. One debugging session at a time; it ends after 10 minutes without use. Restart Claude Code to get the tool.',
            with: [],
        },
        'tools-testreport': {
            does: 'Vitest, a test program for JavaScript, can save its results as a JSON file. Claude loads that file and then asks for the summary, the list of failures or a single error, so the whole report does not fill the conversation.',
            when: 'Hundreds of tests fail in a large project, and the result file is too long to read in one go.',
            example: 'Run npx vitest run --reporter=json --outputFile.json=reports/vitest.json, then ask Claude which failures mention timeout.',
            after: 'It does not run the tests. After a new run Claude has to load the new file, because it works on a saved copy. The report must be inside the project and may have at most 10 MB, 2,000 test files and 20,000 results. Restart Claude Code to get the tools.',
            with: [],
        },
    },
    options: {
        OMC_RULES_FOLLOW_SYMLINKS: 'Turn it on if rule files are symbolic links to other files in the project. Without it OMC skips them. With it, links out of the project or your user rules folder are skipped, also a linked project rules folder that loads without it.',
        OMC_ALIAS_WARNINGS_DISABLED: 'It has no effect today, because no old command name shows a notice. If one does later, this setting hides it. OMC_ALIAS_WARNINGS=0 does the same and wins when both are set, so use that one.',
        OMC_ALIAS_WARNINGS: 'Nobody needs it today, because no old command name shows a notice. If one does later, 0 hides it and 1 shows it even with OMC_QUIET=1. Notices also need the count of workflow commands to be on.',
        OMC_DISABLE_ALIAS_RESOLVER: 'For people who set OMC_WORKFLOW_REGISTRY=1 but do not want the count of typed commands that it starts. It does nothing when OMC_ALIAS_RESOLVER_ENABLED is set to 1 or 0, because that setting is read first.',
    },
};
