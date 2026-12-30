export const guide = {
    bundles: {
        'after-compaction': {
            does: 'After a long chat is shortened, Claude still knows what you asked, which files changed, which commands failed and what is open. Claude Code replaces the older part with a summary that loses details; OMC notes the main points for Claude. It also carries a handoff file over /clear.',
            when: 'After two hours Claude suddenly asks what the task was, or repeats a fix that has already failed.',
            after: 'Your prompts are saved in a file on this computer, with the secrets OMC recognises hidden. Claude gets a list of at most 2 KB, so not every detail comes back. Loading HANDOFF.md after /clear is on by default. This bundle does not make chats longer and does not prevent the shortening.',
            youNeed: 'OMC installed as a Claude Code plugin.',
        },
        'session-trace': {
            does: 'You can ask Claude for a timeline of the session: which tools and helper agents it used, how long they took and what went wrong. It also covers OMC\'s own scripts, called hooks. Extras name the kind of each error and find agents that repeat in a loop.',
            when: 'A session is slow or uses far more agents than you expected, and you want to know why.',
            after: 'Look at the timeline before you close or /clear the session: OMC deletes the recording then. Turn this bundle on before the session starts, or tool calls are missing. To see it, ask Claude for the trace timeline or the trace summary. Commands and output are not recorded, apart from up to 200 characters of each error.',
            youNeed: 'OMC installed as a Claude Code plugin.',
        },
        'past-sessions': {
            does: 'Claude can search earlier sessions of this project and open only the parts it needs. OMC also copies old sessions before Claude Code deletes them, and lists the newest ones after @, so that you can attach one to a message. Extras add notes about tool calls or send them elsewhere.',
            when: 'You know that you and Claude have solved this before, but not in which session.',
            after: 'The archive copies old sessions of all your projects, with any secrets in them. Claude\'s tools do not read it; use omc session search with --include-archived. Index and archive stay on this computer and only grow. Extras that use a model or send data out start off. Restart Claude Code to get the tools and the list.',
            youNeed: 'OMC installed as a Claude Code plugin, and earlier sessions of this project that are still on this computer.',
        },
        'sdk-sessions': {
            does: 'For programmers: when your own program starts Claude with createOmcSession(), these settings decide what it knows and may use from the start, such as project files, work rules, code search and library documentation. The SDK is the Claude Agent SDK, a library for such programs.',
            when: 'You write a Node.js program that runs Claude with OMC\'s helper agents, and you want to choose its defaults.',
            after: 'In Claude Code this does nothing. All of it is on by default, so this bundle only turns back on what you had switched off. Library questions go to Context7, an outside service. Exa, language server tools and the approvals for Edit, Write and Bash are on by default too; this bundle leaves them as they are.',
            youNeed: 'A Node.js program that uses the packages oh-my-claude-sisyphus (this is OMC) and @anthropic-ai/claude-agent-sdk.',
        },
    },
    features: {
        'compact-state': {
            does: 'Right after a long chat is shortened, Claude gets a list of your requests, changed files, failed commands, open tasks and git commands. Claude Code shortens a chat that gets too long by itself; this is called compaction. OMC writes the list while you work.',
            when: 'The chat is shortened in the middle of a task, and Claude forgets a rule you gave it at the start.',
            example: 'The chat is shortened while a test still fails. Claude gets your last request, the failed command with its error and the names of the files it changed.',
            after: 'Your prompts are saved in the project\'s .omc folder, with the secrets OMC recognises hidden. Files not used for 30 days are removed. The list has at most 2 KB, so older items can be missing. After a restart Claude also has the tool session_resume, which reads a saved item in full. Works only with the OMC plugin.',
            with: [
                { feature: 'precompact-modes', why: 'Adds the stage of a ralplan or ultragoal run, which the journal does not hold.' },
                { feature: 'handoff', why: 'Covers /clear, after which the journal is not given back.' },
            ],
        },
        'precompact-modes': {
            does: 'Claude knows where it stopped when a long chat is shortened during planning or a long goal. In ralplan, helper agents write a plan and criticise it. ultragoal works through a list of goals, called stories. OMC saves the stage or the story just before the shortening.',
            when: 'The chat is shortened during a long ultragoal run, and Claude is no longer sure which story comes next.',
            after: 'It has an effect only while ralplan or ultragoal runs in this session. Claude gets the name of the stage, or the story and the path of its plan file, not the plan itself. Even with this off, OMC gives back the number of open tasks and says that ralph or autopilot is running. Needs the OMC plugin.',
            with: [
                { feature: 'compact-state', why: 'Also gives back your requests, changed files and failed commands.' },
            ],
        },
        handoff: {
            does: 'You can clear a long chat and go on with the same task. The skill /oh-my-claudecode:handoff writes the goal, the state and the next step to HANDOFF.md, and Claude gets that file after /clear. A second part keeps the end of Claude\'s last answer as a note for each git branch.',
            when: 'The chat has become long, and you want a fresh one without explaining the task again.',
            example: 'Run /oh-my-claudecode:handoff and then /clear. Claude reads the next step from HANDOFF.md, and you only say: go on.',
            after: 'The file part is on by default. It loads once, when under 60 minutes old and unchanged, in the same Claude Code process; over about 2,300 characters only its start and headings load. Branch notes need OMC_HANDOFF=1, written when you turn the switch off and on again here, and last 24 hours. Needs the OMC plugin.',
            with: [
                { feature: 'compact-state', why: 'Covers the automatic shortening of a chat; this covers /clear.' },
            ],
        },
        'trace-events': {
            does: 'In the timeline of a session you see which tools Claude used, how long they took and which calls failed. OMC records helper agents and skills without this. The switch adds tool calls and the runs of OMC\'s own scripts, which are called hooks.',
            when: 'Every step takes longer than yesterday, and you want to find the tool or hook that is slow.',
            example: 'Ask Claude for the trace summary. A table shows each hook with its number of runs, average time, longest time and failures.',
            after: 'OMC deletes the recording when the session ends, also on /clear, so look before that; only a log of hook times stays. Switch this on before the session starts. Commands and output are not recorded. The timeline leaves out hooks that worked and took under a second. Recording stops at 5 MB. Needs the OMC plugin.',
            with: [
                { feature: 'tool-error-trace', why: 'Adds the kind of error to each failed call.' },
                { feature: 'hook-timing', why: 'Writes to the same log of hook times, so you do not need both.' },
            ],
        },
        'tool-error-trace': {
            does: 'Failed tool calls appear in the timeline of the session with the kind of error, for example a timeout, a missing file, a refused permission or wrong input. Up to 200 characters of the message are kept. The trace summary counts the errors by kind and by tool.',
            when: 'Claude fails again and again in a long session, and you want to know if it is always the same error.',
            example: 'Ask Claude to show only the errors in the trace timeline. Each line names the tool, the kind of error and the message.',
            after: 'The extract is part of the real error message, with the secrets OMC recognises hidden. OMC deletes the recording when the session ends. The kind is found by words in the message; if none fits, it is called other. Calls that you interrupt are listed as well. Works only with the OMC plugin.',
            with: [
                { feature: 'trace-events', why: 'Adds the calls that worked and how long each one took.' },
            ],
        },
        'session-replay-cycles': {
            does: 'The trace summary tells you when helper agents repeat in the same order, for example planner, critic, planner, critic. Normally OMC sees such a loop only if it begins with the first agent of the session. With this on, it may begin anywhere among the last 200.',
            when: 'A long run starts one agent after another, and you suspect that two of them pass the work back and forth.',
            example: 'Ask Claude for the trace summary. It can say: 3 planner/critic cycle(s) detected.',
            after: 'It reports a loop and does not stop it. Loops from before the last 200 starts are no longer found. Needs the OMC plugin, which records agent starts anyway; the recording is deleted when the session ends. Restart Claude Code after you change this.',
            with: [],
        },
        'tools-mem': {
            does: 'Claude can look up what was said and done in earlier sessions of this project. Claude Code keeps each session in a file, the transcript. One tool finds matching messages, one lists the messages around them, and one opens the chosen ones.',
            when: 'You had the same error last week, and all you remember is one word of the message.',
            example: 'Ask: how did we fix ECONNREFUSED last week? Claude searches the old sessions, opens the matching message and answers.',
            after: 'The tools appear after a restart of Claude Code and search only this project. The first search reads all its transcripts into an index in the project\'s .omc folder. That text stays in the index even after Claude Code deletes the session; the secrets OMC recognises are hidden. The OMC archive is not read.',
            with: [
                { feature: 'observations', why: 'Adds notes about tool calls, which these tools can search too.' },
            ],
        },
        'session-archive': {
            does: 'Old sessions are kept after Claude Code deletes them, which it does after 30 days without use unless you set another time. When a session starts, OMC makes compressed copies of the sessions that have a week or less left. You can search, restore and continue them.',
            when: 'You want to go back to a session from two months ago, and Claude Code no longer has it.',
            example: 'omc session search invoice --include-archived finds the old session. omc session open with its id prints the command to continue it.',
            after: 'Copies hold the full text, including any secrets in it, from all your projects. The archive only grows until you run omc session prune with --keep-days, --max-entries and --yes. Copies are made only when a session starts, so after a break of more than a week some sessions may already be gone. Needs the OMC plugin.',
            with: [
                { feature: 'tools-mem', why: 'Its tools do not read this archive; they index only transcripts that are still there.' },
            ],
        },
        'session-resources': {
            does: 'You type @ in a message, pick an earlier session, and Claude gets its text with your message. The list has the 30 newest sessions of this project, each named by its title or by your first request. Claude Code calls such attachments resources.',
            when: 'Yesterday\'s session ended with a decision, and today\'s session should start from it.',
            after: 'One session can add up to 32,000 characters to your message, and they count as tokens. You get the conversation and one line for each tool call, without tool output. Keys and tokens of known shapes are hidden, other secrets are not. Restart Claude Code to see the list.',
            with: [
                { feature: 'tools-mem', why: 'Claude looks for the right part itself, and you attach nothing.' },
            ],
        },
        observations: {
            does: 'Later sessions start with a list of notes on what was done in this project. OMC records each tool call in short form. In the background, at the end of a session or the start of the next one, the small Claude model Haiku turns these records into notes, called observations.',
            when: 'You return to a project after two weeks, and neither you nor Claude knows what was already tried.',
            after: 'It uses your Claude limit or credit: one call for every 20 tool calls, up to 10 per session (OMC_OBSERVER_MAX_CALLS). File paths, commands and the last 300 characters of results go to the model. Failed commands are not recorded. Needs the package better-sqlite3 and the OMC plugin; without them nothing is recorded.',
            with: [
                { feature: 'tools-mem', why: 'Lets Claude search the notes and open one in full.' },
                { feature: 'read-gate-history', why: 'Shows Claude the notes about a file when it reads that file.' },
            ],
        },
        'read-gate-history': {
            does: 'Claude sees what earlier sessions noted about a file at the moment it opens the file: up to ten notes, newest first, each with its date and title. The notes come from Observations of tool calls.',
            when: 'Claude is about to try a change in a file, and the same change already failed there last month.',
            after: 'It has no effect until Observations of tool calls has notes about the file. Nothing is shown if the file changed after its newest note, for partial reads or for files under 8 KB. Helper agents see notes only when a large read is warned or refused. Needs the OMC plugin.',
            with: [
                { feature: 'observations', why: 'Required: it writes the notes that are shown here.' },
                { feature: 'tools-mem', why: 'Lets Claude open a whole note, not only its title.' },
            ],
        },
        'obs-remote': {
            does: 'Your own server gets a copy of every record that Observations of tool calls makes: the tool, the file paths, the start of the command and the last 300 characters of the result. The notes that the model writes from the records are not sent.',
            when: 'You use Claude on a laptop and on a server, and you want one log of what was done on both.',
            after: 'File paths, commands and parts of results leave this computer; the secrets OMC recognises are hidden. Put the address in OMC_OBS_REMOTE_URL (https) and the name of the variable with the secret in OMC_OBS_REMOTE_SECRET_ENV. If one is missing, nothing is sent and you see no error. Failed sends are retried for 7 days.',
            with: [
                { feature: 'observations', why: 'Required: it makes the records that are sent.' },
                { feature: 'memory-remote-ingest', why: 'Sends far more text of each call and works without observations.' },
            ],
        },
        'memory-remote-ingest': {
            does: 'An outside memory service gets your successful tool calls and can build a memory of your work from them. Each message holds the input and result of one call, the project folder and the session id. The service must accept the format of claude-mem, a separate memory program.',
            when: 'You already run a service that works with claude-mem, and your OMC sessions should feed it too.',
            after: 'Up to 16 KB of input and 16 KB of result of each call leave this computer, file contents included; recognised secrets are hidden. Needs the OMC plugin, OMC_MEMORY_REMOTE_URL (https, no path) and OMC_MEMORY_REMOTE_KEY_ENV naming the key variable. Without them, or with disableExternalLLM, nothing is sent, silently.',
            with: [
                { feature: 'obs-remote', why: 'Sends only a short record of each call, to a server of your own.' },
            ],
        },
        'sdk-project-context': {
            does: 'Claude knows the rules of the project from the first message when your own program starts it with createOmcSession(). OMC adds the text of AGENTS.md and CLAUDE.md to its instructions, from the working directory and from every folder above it.',
            when: 'Your script runs Claude in a repository, and it should follow the rules you wrote in CLAUDE.md.',
            after: 'The files use tokens in every session; together they are cut at 12,000 characters. The switch is on by default. Turn it off if your program brings its own instructions or must not read folders above. skipContextInjection skips them for one session. Claude Code reads CLAUDE.md itself and ignores this switch.',
            with: [],
        },
        'sdk-ast-tools': {
            does: 'Searching code by its structure, for example for every function call with three arguments, needs no approval when Claude runs in your own program. The tool that replaces such code is approved as well. Both use ast-grep, which reads code as a tree and not as plain text.',
            when: 'At night your program lets Claude look for a code pattern, and nobody is there to approve the search.',
            after: 'The replace tool only shows its changes unless Claude asks it to write; then it changes files without approval. Turning this off does not remove the two tools: your program must approve each call in canUseTool, or it is refused. The switch is on by default.',
            with: [],
        },
        'continuation-enforcement': {
            does: 'When your own program runs Claude, it is told not to stop while its task list has open items, to test its work and to try another way when it is blocked. OMC adds these rules to the instructions of each session that starts with createOmcSession().',
            when: 'Your program gives Claude ten changes to make, and it stops after six with a nice summary.',
            after: 'The rules, on by default, are only text: they say that the system sends Claude back to work, but this switch adds no such check. They use tokens in every session, and longer work uses more. Turn it off for short questions. In Claude Code the switch does nothing.',
            with: [],
        },
        context7: {
            does: 'Claude can read the documentation of a library while it works in your own program, and does not have to rely on memory. Context7 is an outside service that collects such documentation. OMC starts its connector together with the session and approves its tools in advance.',
            when: 'Your program has Claude write code for a new library version, and it uses functions that no longer exist.',
            after: 'Library names and questions go to Context7. It is on by default. The connector is an npm package that npx downloads and runs without a fixed version, so the session needs Node.js and a network. The security setting disableRemoteMcp also turns it off. In Claude Code the switch does nothing.',
            with: [
                { feature: 'exa', why: 'Searches the whole web, not only library documentation.' },
            ],
        },
        exa: {
            does: 'There is a second way to search the web when Claude runs in your own program: Exa, an outside search service. OMC starts its connector, which npx downloads without a fixed version, and approves its tools in advance. It needs your Exa key. Claude\'s own web search stays.',
            when: 'Your program collects articles on a topic, and the built-in web search finds too few of them.',
            after: 'Searches go to Exa and may be billed to the key in EXA_API_KEY. It is on by default. Turning it off keeps Exa off, also while that key is set. In Claude Code the switch does nothing.',
            with: [],
        },
        'allow-edit': {
            does: 'Claude in your own program can change parts of existing files, and no one has to approve it. When the program calls createOmcSession(), OMC puts the tool Edit on the list of approved tools.',
            when: 'Your program has Claude repair code at night, and nobody is there to approve each change.',
            after: 'It is on by default, and turning it off changes little: these sessions also start in the mode acceptEdits, which accepts edits inside the working directory. Only edits elsewhere then need approval by your program (canUseTool). To check every edit, also set another permissionMode in the program.',
            with: [
                { feature: 'allow-bash', why: 'Commands can change files too, so decide about both.' },
            ],
        },
        'allow-write': {
            does: 'New files and complete rewrites need no approval when Claude runs in your own program. The tool Write creates a file or replaces everything in it. OMC approves it in advance for sessions that start with createOmcSession().',
            when: 'Claude generates test files for your program, and they should simply appear in the folder.',
            after: 'An existing file can be overwritten without a question. It is on by default. With the switch off, Claude still writes inside the working directory, because these sessions start in the mode acceptEdits. Other places then need approval by your program, and another permissionMode makes that the rule everywhere.',
            with: [
                { feature: 'allow-edit', why: 'Covers changes to parts of a file; for one rule, set both.' },
            ],
        },
        'allow-bash': {
            does: 'Shell commands such as tests, git or an install run without approval when Claude works in your own program. When the program calls createOmcSession(), OMC puts the tool Bash on the list of approved tools.',
            when: 'Your program lets Claude run the tests and repair what fails, with no person watching.',
            after: 'It is on by default, so a wrong command can delete or send data without a question. Turned off, your program must approve commands in canUseTool, or they are refused. Even then some pass: simple file commands in the working directory, such as mkdir, mv and rm, and code run through OMC\'s own Python tool.',
            with: [],
        },
        'lsp-tools': {
            does: 'Your own program can let Claude ask where a function is defined, where it is used and which lines have errors, with no one to approve it. The answers come from a language server, the program that gives an editor the same information.',
            when: 'Your program has Claude repair type errors, and each question about the code would wait for an approval.',
            after: 'It is on unless features.lspTools is false in omc.jsonc. OMC does not install language servers. With the option OMC_LSP_APPLY on, these tools can also change files without approval. With the switch off, your program must approve each call, or it is refused. Claude Code ignores the switch, but not the option.',
            with: [],
        },
    },
    options: {
        OMC_MIGRATE_LEGACY_STATE: 'Rarely needed. The mission board is a part of the status line that lists running agents and teams. If an older OMC left its file mission-state.json in the shared state folder, a session without one gets a copy. Nothing else is copied.',
        OMC_LSP_APPLY: 'For people who want a rename done in all files at once. Off, lsp_rename only lists the edits and lsp_replace_symbol is missing. On, both can write to your files. It works in Claude Code too, after a restart.',
    },
};
