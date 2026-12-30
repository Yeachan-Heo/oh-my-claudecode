export const guide = {
    bundles: {
        'short-output': {
            does: 'Claude reads a shorter version of long output from builds, git, passing test runs and other known commands, so the conversation fills more slowly. Error lines stay in. The full output is saved in the project, and Claude can search it or open the cut part.',
            when: 'Passing test runs and long build logs fill the conversation, and its history gets shortened in the middle of a task.',
            after: 'Claude no longer sees every line unless it opens the saved copy, kept 7 days. Failed, piped or combined commands are not cut. Recognized keys and passwords are hidden only in output of successful commands. Restart Claude Code to get the tools that search and open saved output.',
            youNeed: 'OMC installed as a Claude Code plugin.',
        },
        'usage-limits': {
            does: 'Adds a line at the bottom of Claude Code: how much of your five-hour and weekly limits is used, how full the conversation is, the model, and the helper agents at work. Extras estimate what a task list will cost and tell Claude to keep to the main goal near a limit.',
            when: 'You pay for a Claude subscription and keep running into the five-hour limit in the middle of a task.',
            after: 'Restart Claude Code to see the line. OMC asks Anthropic for your limits with your Claude login, at most every 90 seconds. If another tool already owns the status line, OMC leaves it alone and the line does not appear. Nothing is paused at a limit unless you install the five-hour guard yourself.',
            youNeed: 'A Claude subscription login to see the limits. With an API key the rest of the line still works.',
        },
        'spending-limits': {
            does: 'Long runs that work without you, such as ralph, autopilot or team, stop at the amount you set. Claude gets a warning at 90%. At 100% new work is refused, and Claude is asked to write down what is done and what is left.',
            when: 'You leave Claude working overnight and want to decide in advance roughly how much it may cost.',
            after: 'It limits nothing until you set an amount, e.g. OMC_RUN_BUDGET_USD=5 in the env block of settings.json. Ordinary chats are never stopped, and workers of omc team are not counted. Without OMC_AFK_INCLUDE_USER_SETTINGS=1, omc ralph afk has no limit or will not start. Dollars are estimated from list prices.',
            youNeed: 'A limit in dollars or tokens that you set yourself, and OMC installed as a Claude Code plugin.',
        },
        'quiet-context': {
            does: 'OMC adds its own hints and instructions to the conversation while Claude works. This leaves out the routine hints around tool calls and shortens the reminders that long runs repeat. Messages about failures still come.',
            when: 'A long run with many edits and commands gets the same OMC hints again and again, and they fill up the conversation.',
            after: 'Claude is no longer reminded to test its edits. In ralph and autopilot --workflow runs a file path may replace a repeated text. If you also pick Do not repeat the same instructions (off at first), a prompt repeated word for word gets no OMC instructions again, sometimes even after Esc Esc removed the first.',
            youNeed: 'OMC installed as a Claude Code plugin.',
        },
    },
    features: {
        'compress-output': {
            does: 'Before Claude reads the output of a command OMC knows, lines that say little are removed, such as passed tests or download progress. Error and summary lines stay. A note says how many lines were cut and where the full output is saved.',
            when: 'A passing test run prints two thousand lines, and all Claude needs to know is that it passed.',
            example: 'After npx vitest run passes with 400 test files, Claude gets the totals, not a line for each file.',
            after: 'A failed command (non-zero exit) is never cut, nor are piped or combined ones. Claude can miss something in cut lines. Set to 1, it also hides recognized secrets in successful output. If you never set this, only go test and your trusted rules are cut. Mode shadow cuts nothing and only records the possible saving.',
            with: [
                { feature: 'output-index', why: 'Lets Claude search the saved output, so it need not run the command again.' },
            ],
        },
        'output-index': {
            does: 'Keeps the full text of command output that OMC shortened. Claude gets two tools: one searches the saved output, the other opens a chosen part.',
            when: 'A log of a passing build or test run was cut, and a detail you need is in the removed part.',
            example: 'After a long npx vitest run that passed, ask Claude how long one test file took. It searches the saved log and does not run the tests again.',
            after: 'Output of a failed command is not saved. The saved text stays in the .omc folder of the project and can be searched for 7 days. The tools appear after you restart Claude Code. If nothing is shortened, there is little to search.',
            with: [
                { feature: 'compress-output', why: 'It shortens the output whose original is kept here.' },
            ],
        },
        'compress-pointers': {
            does: 'Claude still knows which command outputs it can open after Claude Code has replaced a long history with a summary, which is called compaction. It gets a short list of the newest saved outputs, each with the call that opens it.',
            when: 'After compaction, Claude runs the whole test suite again only to see a log it already had.',
            after: 'The list names at most 8 outputs, each with its tool, size and id, not its content. Outputs of helper agents are not listed. If nothing from the session was saved, no list appears.',
            with: [
                { feature: 'output-index', why: 'Required: the list points to the outputs it saves.' },
            ],
        },
        'tools-compress': {
            does: 'Claude can ask for a shorter version of a long log, search result, diff or JSON file and does not have to read all of it. OMC cuts the text by fixed rules, without calling a model, and keeps the original so that Claude can open it later.',
            when: 'You ask Claude to check a log file with thousands of lines, and reading it whole would fill the conversation.',
            example: 'Ask Claude to use ctx_compress on build.log. It gets the important lines and an id that opens the full text.',
            after: 'Claude decides when to use the tool, so name it if Claude keeps reading whole files. It takes files inside the project. A text over 2 MB, or one where little would be saved, is not returned. Originals can be opened for 7 days. The tool appears after you restart Claude Code.',
            with: [
                { feature: 'output-index', why: 'Adds a search over the originals; without it Claude can only open them by id.' },
            ],
        },
        'pressure-output': {
            does: 'One huge log is less likely to overflow a conversation that is nearly full. OMC cuts the output of a command to the space that is left. Claude keeps the beginning and gets the path of a file with the full output.',
            when: 'The conversation is all but full, and the next command is about to print a very long log.',
            after: 'It acts only in about the last 8,000 free tokens, and cuts the end, where errors often stand. It needs OMC_PRESSURE_WINDOW_TOKENS set to your model\'s window, for example 200000, and the OMC status line. Failed commands, commands of helper agents and error output (stderr) are not cut.',
            with: [
                { feature: 'hud', why: 'Required: it measures how full the conversation is.' },
                { feature: 'compress-output', why: 'First removes unimportant lines, so less is lost at the end.' },
            ],
        },
        'tools-sandbox-run': {
            does: 'Claude can work through a lot of data with a short script and read only the result. Short output comes back whole. Of long output Claude sees the parts it asked for, or the beginning and the end, and the rest is saved for searching.',
            when: 'Claude should count something in a large data file, and printing the file would fill the conversation.',
            example: 'Ask how many rows in sales.csv have no price. Claude runs a few lines of Python and gets a number, not the table.',
            after: 'Despite the name sandbox_run, nothing is locked away: the code can use your files and network, and your Bash permission rules do not apply to it. Each run stops after 30 seconds. Two more tools come with it: one runs up to 10 bash commands, one saves files or web pages for searching. They appear after a restart.',
            with: [
                { feature: 'stored-source', why: 'Lets a script take a saved output as its input.' },
            ],
        },
        'stored-source': {
            does: 'A script that Claude runs can take a saved result as its input file: an earlier command output, a stored document or the report of a helper agent. Only what the script prints comes back to the conversation.',
            when: 'A long log is already saved, and Claude needs to count the errors in it without reading it all.',
            after: 'It does nothing without the tool that runs the scripts. A shortened command output works only if it was saved for searching, and an agent report only with OMC_AGENT_RESULT=1. The script reads a temporary copy, which is deleted after the run. A result over 64 MB is refused.',
            with: [
                { feature: 'tools-sandbox-run', why: 'Required: its scripts are the ones that read the saved result.' },
                { feature: 'output-index', why: 'Saves shortened command output, so scripts can read that too.' },
            ],
        },
        rtk: {
            does: 'Claude\'s commands print less. Before each one, OMC asks rtk, a separate program that shortens the output of common tools, whether it has a shorter form. If it has, that form runs; if not, the command runs as written.',
            when: 'You already use rtk in your own terminal and want Claude\'s commands to go through it too.',
            after: 'A rule that makes Claude Code ask you before a command may not match the rewritten one, so it can run without asking; this depends on your rtk version. Commands you had allowed may start to ask. You need rtk 0.25.0 or newer. In auto mode nothing is rewritten.',
            with: [
                { feature: 'compress-output', why: 'Shortens output too, but skips commands that already go through rtk.' },
                { feature: 'rtk-check', why: 'Shows in advance how rtk would change a command.' },
            ],
        },
        'rtk-check': {
            does: 'The command omc rtk-check prints what rtk would run in place of your command. rtk is a separate program that shortens command output for Claude. You also see when rtk has no shorter form or when your own rules forbid the command.',
            when: 'Before you let rtk rewrite Claude\'s commands, you want to see what it does to the ones you use most.',
            example: 'omc rtk-check git status shows the command that rtk would run, or says that it has none.',
            after: 'Nothing changes in Claude\'s sessions; this is a command for your terminal. The command you check is not run, but rtk may note the check in its own files. The rtk program must be installed.',
            with: [
                { feature: 'rtk', why: 'Turns on the rewriting that you preview here.' },
            ],
        },
        sparkshell: {
            does: 'omc sparkshell runs one command and prints a few lines in place of its full output: the exit code, a summary written by the model Haiku, and lines that mention errors or warnings.',
            when: 'A deployment script prints pages of text, and you only want to know if it worked and what went wrong.',
            example: 'omc sparkshell -- npm run build prints the exit code, a short summary and the warnings.',
            after: 'The output goes to Haiku in a paid model call, with keys OMC recognizes hidden. The full output is not kept, and omc sparkshell exits with 0 even if your command fails. It needs the claude program with a login; ANTHROPIC_API_KEY is not passed on. With no answer in 20 seconds you get no summary.',
            with: [],
        },
        hud: {
            does: 'Claude Code can show one status line, and this fills it with OMC\'s own, called HUD. You see the used part of the five-hour and weekly limits, how full the conversation is, the model, the helper agents at work and how many tasks are done.',
            when: 'You want to see that a limit is close, or the conversation nearly full, before it interrupts your work.',
            example: 'ctx:67% means the conversation fills 67% of the space Claude has. todos:2/5 means two of five tasks are done.',
            after: 'It appears after a restart and refreshes at most every 15 seconds. The limits are fetched with your Claude login; rateLimits: false under omcHud.elements in settings.json stops that. Another tool\'s status line stays as it is. /oh-my-claudecode:hud minimal shows less, full shows more.',
            with: [
                { feature: 'cost-forecast', why: 'Adds the expected cost of the task list to this line.' },
                { feature: 'quota-horizon', why: 'Uses the limit figures this line collects.' },
                { feature: 'five-hour-guard', why: 'Decides from the same figures when to pause sessions.' },
            ],
        },
        'cost-forecast': {
            does: 'When Claude works through a task list, OMC takes the average cost of the finished tasks and applies it to those still open. The status line then shows the amount spent, the expected total and the number of tasks done.',
            when: 'Claude has split a big job into many tasks and you want to know early whether it will cost two dollars or twenty.',
            example: '$1.00 -> ~$2.50 (2/5) means: one dollar spent on two of five tasks, so about 2.50 expected in total.',
            after: 'The estimate appears once two tasks are done. It is an average, so one large task at the end makes it wrong. If the expected total is above $5, the line adds "sonnet?", a hint to pick a cheaper model; OMC_COST_THRESHOLD changes the amount. Nothing is stopped or switched for you.',
            with: [
                { feature: 'hud', why: 'The estimate is shown in this status line and nowhere else.' },
            ],
        },
        'quota-horizon': {
            does: 'Once 70% of the five-hour limit or 85% of the weekly limit is used, Claude gets a short note with the figures and the advice to keep each step small. From 90% on, the note says to finish the current step, save the state and leave the rest for later.',
            when: 'A long job is running, and when the limit comes you would rather have one finished part than three half-done ones.',
            after: 'It is advice, and Claude may decide otherwise. The note comes with your next message or a new session, not in the middle of a turn, and is not repeated until the level or the goals change. It names goals only if you use ultragoal, OMC\'s saved list of goals for long runs.',
            with: [
                { feature: 'hud', why: 'Collects the usage figures; without fresh ones no note is sent.' },
            ],
        },
        'five-hour-guard': {
            does: 'A small program watches your five-hour usage. At 97% every tool call, such as running a command or editing a file, waits until the limit resets. The sessions stay open and then continue where they stopped.',
            when: 'Several Claude sessions work overnight on one subscription and should wait for the new window, not break off.',
            after: 'This panel cannot switch it on and always shows it as off. You copy the scripts from tools/five-hour-guard in the OMC repository, add its hook to settings.json and start the program. It needs Python 3 and a Claude subscription. When usage figures are missing or over 3 minutes old, nothing is held.',
            with: [
                { feature: 'hud', why: 'Keeps the usage figures fresh; the omc wait program can do it instead.' },
            ],
        },
        'budget-enforce': {
            does: 'An unattended run, such as ralph or autopilot, cannot go on spending after it reaches your limit. At 90% Claude is told to finish the current step. At 100% it can still read files, write a report and ask you a question; other tool calls are refused.',
            when: 'You start a long run in the evening and do not want to find a bill of 80 dollars in the morning.',
            example: 'With OMC_RUN_BUDGET_USD=5 in the env block of settings.json, a ralph run is stopped at about 5 dollars.',
            after: 'It limits nothing until you set OMC_RUN_BUDGET_USD or OMC_RUN_BUDGET_TOKENS. Ordinary chats and omc team workers are not counted. With only a dollar limit, a model without a known price is refused at once. Without OMC_AFK_INCLUDE_USER_SETTINGS=1, omc ralph afk has no limit or will not start.',
            with: [
                { feature: 'spend-ceiling', why: 'Adds a limit for the whole project over 24 hours or 7 days.' },
            ],
        },
        'spend-ceiling': {
            does: 'OMC adds up what all sessions of the project have spent in the last 24 hours. Once your limit is used up, Claude cannot start more helper agents, and omc team cannot start workers. The main conversation goes on.',
            when: 'Several sessions start helper agents all day, and you want one limit for all of them together.',
            example: 'OMC_SPEND_CEILING_TOKENS=5000000 refuses new agents after five million tokens in 24 hours.',
            after: 'You set the limit yourself in the env block of settings.json. Tokens read from the cache count too, so the total grows fast. A limit in dollars, OMC_SPEND_CEILING_USD, needs a price file named in OMC_PRICING_FILE; without it every new agent is refused. OMC_SPEND_WINDOW=7d counts a week.',
            with: [
                { feature: 'budget-enforce', why: 'Stops a single unattended run at a limit of its own.' },
            ],
        },
        'context-dedup': {
            does: 'When the same prompt arrives again, for example from /loop or a scheduled task, OMC does not add the matching instructions a second time. A project rule is added again only when it is no longer in the conversation.',
            when: 'A scheduled prompt runs every ten minutes, and each time the same instructions land in the conversation.',
            after: 'The text must match exactly, so a reworded prompt gets its instructions again. After you go back with Esc Esc, OMC may count a removed text as still there and skip it. If your Claude Code version does not record added text in its session log, nothing is skipped and rules can repeat more often.',
            with: [],
        },
        'context-delta': {
            does: 'When ralph or an autopilot --workflow run stops too early, OMC sends it back to work. The first time it sends the fixed instruction in full, later only a short note with the path of its file. An autopilot workflow is a list of stages you set up in OMC\'s config.',
            when: 'autopilot --workflow has sent Claude back to the same stage many times, each time with the whole description of the stage.',
            after: 'Plain autopilot is not affected, and workflows need Linux. In ralph only the sentence about ending the run is shortened. Claude has to open the file if it forgot the text. The full text comes again when it changes, after the history is shortened and after /clear.',
            with: [],
        },
        'quiet-notes': {
            does: 'OMC stops adding general advice around tool calls, such as the reminder to test after an edit. Level 2 also drops the hints about helper agents, background work and the task list.',
            when: 'Your own project rules already tell Claude when to test, and the extra advice only takes up space.',
            after: 'Claude is no longer reminded to check its edits. Messages about failed commands and failed edits still come.',
            with: [],
        },
        'context-text-sanitize': {
            does: 'Hidden characters in a file cannot slip into what OMC tells Claude. OMC copies some text from files, logs and saved notes into the conversation. Invisible characters in it become spaces, and tags that could pass for a system message are made harmless.',
            when: 'You work in a repository written by strangers and do not know what its files may hide.',
            after: 'Only text that OMC adds is cleaned, not the files Claude opens or the output of commands. Bad instructions in plain visible words still get through. A text over 20,000 characters loses its middle, and a note says how much.',
            with: [],
        },
        'session-start-context': {
            does: 'A new session does not begin with pages of OMC text. All that OMC adds at the start, such as saved notes and project memory, shares one limit of 6,000 characters. What does not fit is left out, and a notice says so. Text from the beads task tracker is counted apart.',
            when: 'At the start of a session Claude does not know a note you saved, and you want to make room for more.',
            example: 'OMC_SESSION_START_CONTEXT_BUDGET=9000 in the env block of settings.json leaves more room for notes.',
            after: "There is no switch, only a number you can change. Claude Code itself cuts such text at 10,000 characters, so a much higher number gains nothing. With OMC_REPO_MAP_START=1, which adds a short map of the project's code, the default grows by the map's size, to 9,800 at most.",
            with: [],
        },
        'mcp-payload-filter': {
            does: 'Words on your list reach Claude as a code when an MCP server sends them. An MCP server is a program that gives Claude extra tools. When Claude sends the code back, the server gets the real word again.',
            when: 'Replies of an MCP server contain a project\'s secret code name, and you do not want it to stand in the conversation as plain text.',
            example: 'With {"terms": ["Bluebird"]} in mcp-payload-filter.json, Claude reads [[x:426c756562697264]] where the server wrote Bluebird.',
            after: 'The code is only the word written in hex, so Claude or anyone else can turn it back: it is not protection for real secrets. It works only for a server that you start with omc mcp-filter -- <server command>. Without a word list in mcp-payload-filter.json everything passes unchanged.',
            with: [],
        },
        headroom: {
            does: 'The command omc --headroom opens a session whose requests to Claude first pass through Headroom, a separate program that you install. A program in such a place is called a proxy. OMC can start it, stop it and check that it answers.',
            when: 'You already use Headroom and want your Claude Code sessions to go through it.',
            example: 'Run omc headroom start, then omc --headroom. When you are done, omc headroom stop ends the proxy.',
            after: 'It works only with an Anthropic API key; a Claude subscription login is refused. So are Bedrock, Vertex and an address already set in ANTHROPIC_BASE_URL. Remote Control does not work in such a session. Sessions you start without --headroom are not affected.',
            with: [],
        },
        'time-envelope': {
            does: 'Claude knows what time it is and how long you were away. Each message you send gets one extra line with the day, date, time and time zone. From the second message on, the line also says how long ago the previous one was.',
            when: 'You come back to a session the next morning, and Claude still talks as if you had just left.',
            example: '[time] Tue 2026-12-15 09:10:00 CET (Europe/Berlin) +10h means that your last message was ten hours ago.',
            after: 'The line goes to Claude; your own message stays as you typed it. No new time comes while Claude works on one long task, only with your next message. The time zone is that of your computer unless OMC_USER_TIMEZONE names another, for example Europe/Warsaw.',
            with: [],
        },
        toolprune: {
            does: 'Claude no longer carries the descriptions of a few tools that your project does not use. OMC looks at the last five longer sessions and blocks each unused tool with a deny rule. Only NotebookEdit and nine OMC tools can be removed.',
            when: 'Nobody edits notebooks in this project, yet Claude gets the notebook tool in every session.',
            after: 'Claude cannot use a removed tool, and turning this off does not bring it back: run omc toolprune restore. Nothing is removed until five sessions with at least 20 tool calls each were recorded, nor within an hour of the last session. Mode propose removes nothing; in Claude, omc toolprune propose lists them.',
            with: [],
        },
        'model-cost': {
            does: 'The command omc model-cost prints in your terminal how many dollars went to one model or to each of them. The figures come from CodexBar, a program outside OMC that keeps a cost report for Codex and Claude.',
            when: 'At the end of the week you want to see which model took most of the money.',
            example: 'omc model-cost --provider claude --mode all --days 7 prints one line for each model, the most expensive first.',
            after: 'Without --provider claude the command shows Codex. Without --mode all it shows only the model that cost most on the latest day. The figures are those of CodexBar, so a day it did not record is missing.',
            with: [],
        },
    },
    options: {
        OMC_COMPRESS_STATS: 'Gives Claude the tool ctx_stats, which adds up what ctx_compress saved in this session or in 30 days. Automatic cuts of command output are not counted. It is on by default; turn it off if you want one tool fewer.',
        OMC_HUD_DISABLE_NPM_FALLBACK: 'OMC takes the status line from its plugin first and from an npm package last. Turn this on if an old npm copy keeps being used. When nothing else can be loaded, the line then shows what is wrong and how to repair it.',
        OMC_SPEND_MODE: 'Set OMC_SPEND_LAUNCH_BOUND_TOKENS, the most one agent may use: a running agent is stopped there, and without the number none starts. Needs a token limit; a dollar limit refuses every agent. The default mode already refuses at the limit.',
        OMC_HEADROOM_BEACON: 'OMC normally starts Headroom with its beacon switched off. Turn this on only if you know what your version of Headroom sends and want it sent. It takes effect after omc headroom stop and a new omc headroom start.',
    },
};
