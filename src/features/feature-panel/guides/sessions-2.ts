import type { GuideFile } from '../types.js';

export const guide: GuideFile = {
  bundles: {
    'omc-diagnostics': {
      does: 'You can find out what went wrong inside OMC. When one of its scripts crashes or runs too long, the error is saved, and omc crash list shows it. OMC also notes language servers it starts, and Claude gets a tool that reports OMC\'s version, folders and settings.',
      when: 'OMC does something odd or stops reacting, and you want facts before you ask for help.',
      after: 'Only failures after you turn it on are saved. The file can contain paths and private text and stays on your computer, unless you set a Sentry address (a service that collects errors) or confirm a GitHub report. At most once a day a line tells you about unreported failures. Claude gets its tool after a restart.',
      youNeed: 'OMC installed as a Claude Code plugin. Without it, failures of OMC\'s scripts (hooks) are not saved.',
    },
    'omc-updates': {
      does: 'You choose how to keep up with OMC. With the notice, Claude is told at session start that new switches wait for your decision. With automatic updates, OMC installs its new versions in the background; this works only for OMC installed with npm, not for the plugin.',
      when: 'You keep putting off omc update, or you want to hear when OMC has a new switch to decide on.',
      after: 'The message that a new OMC version exists appears even without this set. An automatic update installs new code without asking you. The plugin is not updated by this set: run /plugin marketplace update omc in Claude Code. The notice of new switches goes to Claude; omc whats-new shows you the list.',
      youNeed: 'For automatic updates: OMC installed with npm, and the OMC plugin not enabled. For the notice: a Telegram bot, because the only switch it counts today needs one.',
    },
  },
  features: {
    'crash-log': {
      does: 'Keeps a list of OMC\'s own failures. OMC works through small scripts that Claude Code runs (hooks), a tool server and the omc command. When one of them crashes, or a hook runs past its time limit, the error goes into a file, and equal errors are counted together.',
      when: 'OMC behaves oddly after an update, and you want to see which of its scripts failed.',
      example: 'omc crash list shows that session-start.mjs failed three times today. omc crash show, with the signature from that list, prints each failure.',
      after: 'Error lines can contain file paths and private text; they stay on your computer. A report is sent only if you set OMC_CRASH_SENTRY_DSN, the address of a Sentry project (a service that collects errors), or confirm a GitHub issue in omc crash report. Failed hooks are recorded only with the OMC plugin.',
      with: [
        { feature: 'debug', why: 'Prints more detail while you repeat the failure; it saves nothing itself.' },
      ],
    },
    'process-registry': {
      does: 'You can see which helper programs were left behind when their session ended. OMC notes each language server it starts (a program that understands code) and each model program it runs for a council, a skill that puts one task to several models.',
      when: 'Your computer is slow after a session crashed, and you suspect that OMC left something running.',
      example: 'omc doctor processes marks number 4242 as orphan, which means that the program that started it is gone. omc doctor processes --stop 4242 ends it.',
      after: 'Only programs started after you turn it on are noted; team workers and language servers inside a container are not. Listing ends nothing; the stop command takes one orphan at a time and refuses when it is not sure. On Windows it only lists. The notes hold no commands or texts.',
      with: [],
    },
    'tools-info': {
      does: 'Claude can look up how OMC is set up instead of guessing. The tool omc_info reports the version, where OMC keeps its files, the settings in use, which tools are on, active modes, hooks that may get in each other\'s way, and language servers.',
      when: 'You ask Claude why an OMC tool is missing, and it can only guess.',
      example: 'Ask Claude: is the web search tool of OMC on? It calls omc_info and finds the line for web.',
      after: 'The report becomes part of the conversation, so your model provider receives it. Settings with KEY or TOKEN in the name appear only as set; most other values are shown. A long report is cut. The tool appears after you restart Claude Code. After /clear, the permission mode shown may be that of the earlier session.',
      with: [],
    },
    debug: {
      does: 'Shows errors that some OMC scripts normally hide, and what these scripts are doing. The messages cover, for example, project memory, the check of tool results and the status line. They go to stderr, the output that programs use for errors.',
      when: 'You look for a fault in OMC, or a developer asked you for more detail about it.',
      after: 'Hook messages do not show in the chat; claude --debug writes them to a log. Turning it off here writes 0, and a few scripts still print then; omc features reset debug stops them all. The messages can contain details of your project. Many OMC scripts have no such messages.',
      with: [
        { feature: 'crash-log', why: 'Saves crashes in a file, while these messages are only printed.' },
      ],
    },
    'hook-timing': {
      does: 'Shows how much waiting time OMC adds. OMC runs small scripts (hooks), for example before and after Claude uses a tool. For each run, the script\'s name and its time in milliseconds are added to the file hook-timing.jsonl.',
      when: 'Claude pauses before every command, and you want to know whether an OMC script is the cause.',
      example: 'A line with "hook":"pre-tool-enforcer.mjs" and "ms":840 means that this script took 0.84 seconds.',
      after: 'You read the file yourself. It is in ~/.omc/state/jev, unless OMC_JEV_LOG_DIR names another folder, and it keeps growing unless you set a limit, for example OMC_JEV_LOG_MAX_MB=10. A script that the system kills leaves no line. What you or Claude write is not recorded. Works only with the OMC plugin.',
      with: [
        { feature: 'trace-events', why: 'Writes the same times, so you need only one of the two.' },
      ],
    },
    'policy-file': {
      does: 'omc doctor conflicts also tells you where your Claude Code setup breaks your own rules. You write the rules in the file .omc/policy.jsonc, for example that a certain hook must be present or that no password may stand in the settings.',
      when: 'Your team agreed on safety settings, and you want to see whether this computer still follows them.',
      example: 'The policy requires a hook that someone removed. omc doctor conflicts lists it under Policy and reports a conflict.',
      after: 'It only reports: nothing is blocked or repaired. The file is read from the folder where you run the command; if it is missing, the report says that nothing was checked. A broken rule or an unreadable file counts as a conflict. omc policy check shows the same results without this switch.',
      with: [],
    },
    'tool-response-probe': {
      does: 'Developers see what Claude Code hands to OMC after a tool call. For each call, one line in your file gives the tool\'s name, the names of its inputs and the structure of the result. A text is stored as its length and a sample of up to 200 characters.',
      when: 'You write an OMC script that changes tool results and must know their exact structure.',
      example: 'Start Claude Code with OMC_PROBE_TOOL_RESPONSE=/tmp/probe.jsonl and let it read a file. The new line shows which field holds the text.',
      after: 'The samples are real text from your files and commands; OMC hides only passwords and keys that it recognises. The file stays on your computer. After 20 lines for a tool, nothing more is written for it. This panel cannot switch it on: you set the variable yourself. Works only with the OMC plugin.',
      with: [],
    },
    'start-fingerprint': {
      does: 'You can see which parts of OMC\'s start text change from one session to the next. For each part OMC saves the heading, size, position and a checksum, a short code that changes when the text changes. omc doctor cache turns this into a report.',
      when: 'You want to know why the beginning of each session is not reused from the provider\'s cache, where repeated text is cheaper.',
      example: 'After a few sessions, run omc doctor cache. It lists each part and how often it changed.',
      after: 'Your sessions stay the same. The texts are not saved, but their headings are. The last 50 starts are kept in the project\'s OMC state folder; a start in which OMC added no text is not counted. Works only with the OMC plugin.',
      with: [],
    },
    'whats-new-notice': {
      does: 'Claude learns at session start that OMC has new switches you have not decided on, and how many. The skill /oh-my-claudecode:whats-new then asks you about each one, and you answer on, off or later.',
      when: 'You updated OMC and do not want to read release notes to learn what you can turn on now.',
      example: 'Claude gets the line "1 new switch waits for a decision". You run /oh-my-claudecode:whats-new and answer the question.',
      after: 'The line goes to Claude, so you may not see it; omc whats-new shows the list. Only switches on a short list that OMC keeps are counted. Now it holds one, replying from chat, which needs a Telegram bot: without a bot the line never appears. It returns until you answer on or off.',
      with: [],
    },
    'auto-update-silent': {
      does: 'OMC stays current without your help. When a session starts, it looks for a newer version in the background and installs it. This works only for OMC installed with npm. The OMC plugin is updated through Claude Code instead.',
      when: 'You use OMC from npm on several computers and keep forgetting to run omc update.',
      after: 'New versions are installed without asking, so OMC can behave differently from one day to the next. It looks at most once in 24 hours, and never while the OMC plugin is enabled or strict security mode is on. After three failures in a row it waits for days. The log is .omc-update.log in your Claude settings folder.',
      with: [
        { feature: 'security-disable-auto-update', why: 'While it is on, no automatic update runs.' },
      ],
    },
    'auto-upgrade-prompt': {
      does: 'Changes one sentence in the message that a new OMC version is available. On, it tells you to run omc update now or to install the plugin. Off, it only says that you can run omc update later. The message itself appears in both cases.',
      when: 'You update OMC on your own schedule and do not want to be told to upgrade now.',
      example: 'Off, the message ends with "To update later, run: omc update".',
      after: 'On by default. It installs nothing and does not hide the message. OMC installed as a plugin from its marketplace, a list from which Claude Code installs plugins, ignores this switch and always names the plugin commands.',
      with: [
        { feature: 'auto-update-silent', why: 'Installs the update for you instead of only telling you about it.' },
      ],
    },
    'disable-tools': {
      does: 'Claude no longer sees the OMC tools you name. Tools come in kinds with short names, for example lsp for code navigation, wiki for the project wiki and python for running Python. You list the names in OMC_DISABLE_TOOLS, separated by commas.',
      when: 'Claude keeps using an OMC tool you do not want, or the tool descriptions take up too much of the conversation.',
      example: 'Put OMC_DISABLE_TOOLS=python,wiki in the env part of settings.json. After a restart Claude has neither OMC\'s Python tool nor the wiki tools.',
      after: 'Skills that rely on a hidden tool can no longer use it. A misspelled name is ignored without a message. A name here wins over OMC_ENABLE_TOOLS. It applies after you restart Claude Code and only to OMC\'s own tools. All names are in docs/TOOLS.md. This panel cannot set the list; you write it yourself.',
      with: [
        { feature: 'tools-info', why: 'Lets Claude tell you which kinds are on, off or hidden.' },
      ],
    },
    'plugin-dir': {
      does: 'Claude Code loads OMC\'s skills, agents and scripts from the folder you name instead of the installed plugin. A change to a skill or a hook script there is used in the next session, with no install step in between.',
      when: 'You change OMC\'s own code and want to try the change before you publish it.',
      example: 'omc --plugin-dir ./oh-my-claudecode starts a session with the code in that folder.',
      after: 'It counts for one start only, so this panel cannot switch it on. CLAUDE.md is not read from the folder: omc setup --plugin-dir-mode takes it from where your omc command is installed. If you start claude instead of omc, also set OMC_PLUGIN_ROOT. Changes in src need a build first.',
      with: [],
    },
    profiles: {
      does: 'You can keep several Claude Code setups side by side, for example one for work and one for yourself. Each profile is a folder with its own settings, memory, skills and sessions. omc profile manages them, and omc launch starts Claude Code with one of them.',
      when: 'You use two Claude accounts on one computer and do not want their settings to mix.',
      example: 'omc profile create work makes a setup, and omc launch --profile work starts Claude Code with it.',
      after: 'Do not start with it now: it is removed in the next major version. Set CLAUDE_CONFIG_DIR to a separate folder for each account instead. A profile does not limit which files Claude can reach, and a Claude Console login without an API key is shared by all profiles. The command needs no switch.',
      with: [],
    },
    'term-prompt': {
      does: 'Claude answers right in your terminal when you type @omc and a question. The next question continues the same conversation. Your prompt can also show the model\'s name and dots for how full that conversation is.',
      when: 'You work in the terminal and want to ask something quickly without opening Claude Code.',
      example: 'Add eval "$(omc term init bash --name shop)" to ~/.bashrc and open a new terminal. Then type: @omc explain the last commit',
      after: 'Each question is a Claude call that costs money or uses your limit. A conversation stays in the folder of its first question, even if you move elsewhere. omc term run --include-history also sends your last 20 commands. With omc term init bash --default, each unknown command goes to Claude. For bash, zsh and fish.',
      with: [
        { feature: 'bash-history', why: 'In bash, the history you send then also holds Claude\'s own commands.' },
      ],
    },
    'friction-hygiene': {
      does: 'The report shows more about wasted space in your sessions. omc session friction report looks for overlong histories, errors and other trouble. This adds how much text came from hooks, how many results were almost empty and which actions Claude repeated three times or more.',
      when: 'A session filled up quickly, and you want to know whether hooks or repeated commands caused it.',
      example: 'omc session friction report --since 24h then shows, for example, "Repeated actions: Bash:npm test x6".',
      after: 'The report then quotes the start of repeated commands, file paths and search patterns. OMC masks the passwords it recognises, but maybe not all, so read the report before you share it. It is made on your computer and sent nowhere. Adding --hygiene to the command does the same for one run.',
      with: [],
    },
    'native-first': {
      does: 'For a simple request, Claude is told to use commands of Claude Code itself: /init, /code-review and /security-review. OMC is kept for cases where you name OMC or another model, or ask for a stricter review. Claude gets this as one line at session start.',
      when: 'You ask for a quick code review, and Claude starts a large OMC review instead.',
      example: 'With "review my changes" Claude should pick /code-review. With "review my changes with OMC" it should use OMC.',
      after: 'It is only advice, so Claude may still choose otherwise. The line can be left out when other start texts use up the room OMC allows itself. Agents, team workers and sessions run by scripts do not get it. Works only with the OMC plugin.',
      with: [],
    },
    onboarding: {
      does: 'Claude shows you around OMC. It gets a list of ten things to try together, among them planning, memory, the status line and notifications. It marks each one when you have tried or declined it, and the open ones come back in the next new session.',
      when: 'You have just installed OMC and do not know where to start.',
      example: 'Claude offers to plan a small task with you. You say skip, and it marks that item, so it is not offered again.',
      after: 'The open items use some room in every new conversation until all are marked; then the tour does not return. Claude may ask for permission to edit the list, a file in your Claude settings folder. Resumed sessions, agents and team workers do not get the list. Works only with the OMC plugin.',
      with: [],
    },
    'claude-md-management': {
      does: 'Claude knows how to use OMC in every project. CLAUDE.md is a file of instructions that Claude reads when a session starts. OMC setup and updates write OMC\'s part into the global CLAUDE.md, the one for all projects, and keep it current.',
      when: 'You write your global CLAUDE.md yourself and want no program to change it: then turn this off.',
      after: 'On by default. If you edit OMC\'s part yourself, the next update replaces it; the old file is kept as a backup. When this is off, OMC neither writes the file nor tells you that its part is out of date, and text already there stays. A CLAUDE.md inside a project is not affected.',
      with: [],
    },
    'bash-history': {
      does: 'You can find Claude\'s shell commands in your own terminal and run them again. After a command succeeds, OMC adds it to ~/.bash_history, the file where the bash shell keeps your past commands.',
      when: 'Claude ran a long command that worked, and the next day you want to run it yourself.',
      example: 'Claude runs docker compose up -d. Later you open a new bash terminal, press Ctrl+R and type docker to find it.',
      after: 'On by default. Your history then holds commands you never typed, with no mark on them. A password inside a command is saved too, unless it is in OMC\'s own secret store. Shells such as zsh and fish do not use this file. Works only with the OMC plugin and not on Windows.',
      with: [],
    },
    telemetry: {
      does: 'Whoever looks after many OMC installs can see whether updates work. When OMC checks for or installs an update, it sends the kind of event, the result, the time, how OMC was installed and a random number that stands for this install.',
      when: 'You manage OMC for a team and collect such messages on your own server.',
      example: 'After omc telemetry on and with an address set, omc update sends update_check_started and then the result.',
      after: 'Nothing is sent until you set an address in OMC_TELEMETRY_URL or telemetry.endpoint; OMC has none built in. It must use https, except on this computer. Prompts, file names and account names are never included. The random number stays until you delete it. Plugin updates made in Claude Code are never reported.',
      with: [],
    },
  },
  options: {
    OMC_DEBUG_HOOKS: 'For finding out why OMC did not react to a message you typed. The line is not shown in the chat; start claude --debug to get it in a log. Timeouts of its other scripts go there anyway. OMC_DEBUG=1 includes this and prints much more.',
    OMC_POLICY_SESSION_CHECK: 'For people with a policy file. Run omc policy accept first: it saves the current state if no rule is broken. Later changes are then reported to you, not to Claude. It needs the OMC plugin, but not the main switch.',
    OMC_START_STABLE_FIRST: 'Try it if omc doctor cache warns that changing parts stand before constant ones; an unchanged beginning can be reused from the provider\'s cache. It needs five recorded starts, so keep the recording on. Only the order changes.',
    OMC_DISABLE_TELEMETRY: 'For shared or company computers where nobody should turn the reports on by mistake. It wins over omc telemetry on. Set to 0, it does nothing, and the config file decides; there the reports are off by default.',
  },
};
