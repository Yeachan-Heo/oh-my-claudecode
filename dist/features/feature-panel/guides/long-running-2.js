export const guide = {
    bundles: {
        'stop-order': {
            does: 'When Claude is about to finish, five OMC checks can each object with a message of their own. This bundle joins them into one, the most important first. Count only a plain Codex review, off at first, is stricter about Codex reviews in ralph, a mode that works until a task is done.',
            when: 'Claude tries to finish a long run and gets three separate orders to keep going.',
            after: 'The five checks stay as strict; only their answers are joined. With Count only a plain Codex review on, a review inside a longer command does not count, and a second paid one follows. Let go of finished autoresearch runs and Recognize more reasons to stop stay off, because they change when Claude may stop.',
            youNeed: 'OMC installed as a Claude Code plugin, for the joined reply. The review rule matters only in ralph runs with --critic=codex, which need the codex program.',
        },
        'autopilot-runs': {
            does: 'Autopilot turns your idea into working code by itself, and here you decide how. Run settings limit repeated tests and reviews, skip steps or make autopilot wait for your yes. A named workflow is a saved order of stages that you start by its name.',
            when: 'Autopilot has been testing and fixing for an hour, and you want a limit or a moment to step in.',
            after: 'The panel can switch a pause after the description, a pause after the plan, and skipping the tests or the final review. Limits and workflows you write in .claude/omc.jsonc or ~/.config/claude-omc/config.jsonc. Claude can miss most run settings; OMC enforces only maxIterations. Named workflows ignore pauses and skips.',
            youNeed: 'Nothing else for the run settings. Named workflows need Linux with the flock program.',
        },
        'scheduled-watch': {
            does: 'Your chat tells you what happened in a project while you were away. A watcher runs in the background and reports new commits, a changed branch and tmux terminals that have gone quiet. It can also follow pull requests and automatic checks of one GitHub repository.',
            when: 'A colleague merges your pull request during lunch, and you want to hear about it on your phone.',
            after: 'Turning this on starts nothing. Run omc event-watch start in the project, and add --gh owner/repo for GitHub. Commit titles and terminal lines with your keywords are sent to the chat. Run omc event-watch stop before you turn this bundle off, otherwise the watcher keeps running.',
            youNeed: 'git, and a connected Telegram, Discord, Slack, Feishu or webhook. For GitHub, the gh program, signed in.',
        },
    },
    features: {
        'stop-primary': {
            does: 'Claude gets one clear answer when it wants to finish, not up to five. The checks look at a nearly full conversation, the token budget, departures from a workflow, modes still running, such as ralph, and code to simplify. The most important objection stands first.',
            when: 'Two checks object at the same moment, and Claude follows the less important one.',
            after: 'The checks themselves do not change. If the token budget stops Claude, the message of the running mode is shortened to its name. The request to simplify code waits until nothing else objects. If the joining step itself fails, all five checks let Claude stop. Works only with the OMC plugin.',
            with: [],
        },
        'stop-gate-strict-critic': {
            does: 'In a ralph run started with --critic=codex, Codex decides when the work is finished. Ralph is a mode that works until a task is done. With this on, the review counts only when Claude ran omc ask codex as one command of its own, not joined with others.',
            when: 'Claude put the Codex review and other commands in one line, and you want a review of its own before ralph may finish.',
            example: 'omc ask codex --agent-prompt critic "..." counts as the review. The same command with && npm test behind it does not, and Claude has to ask Codex again.',
            after: "Ralph ends once Codex approves in a review that counts. A review inside a longer command costs you a second paid one. OMC reads the verdict from the file with Codex's answer, with or without this switch, so other text on the screen cannot pass as a yes. Without --critic=codex it changes nothing.",
            with: [],
        },
        'stop-gate-fallthrough': {
            does: 'An autoresearch run that is over stops getting in the way. Autoresearch is a mode that improves something in rounds against a test you set. A run marked complete or canceled now counts as ended, and OMC goes on to check whether an agent team still has work.',
            when: 'The autoresearch run is complete, yet Claude is told to continue it when it wants to stop.',
            after: 'Two things change. A run marked complete or canceled no longer keeps Claude working. After any ended run, an active team can now do so, where Claude was let go before. Runs still in progress are held as usual.',
            with: [
                { feature: 'autoresearch-loop', why: 'Holds a run in progress more firmly; this one releases a run that has ended.' },
            ],
        },
        'todo-stop-reason-fields': {
            does: 'After a cancel or a login error, OMC less often sends Claude back to work by mistake. Claude Code reports why a turn ended as a short text. OMC now also understands it with hyphens or spaces, and looks for a cancel in more fields of the report.',
            when: 'You canceled a long run, and OMC told Claude to carry on.',
            after: 'More stops pass without a check, so a reason that is misread could end a run too early. Common spellings are recognized without this switch. Usage limits are covered mainly for autoresearch, a mode that improves something in rounds; cancels and login errors in every mode.',
            with: [],
        },
        'autopilot-settings': {
            does: 'You decide how far autopilot goes without you. It describes your idea in detail, plans, writes the code, tests and reviews it. You can limit how often it repeats tests and reviews, leave those steps out, or have it wait for your yes after the description or the plan.',
            when: 'Autopilot should build a feature, but you want to read the plan before it writes any code.',
            example: 'With {"autopilot": {"pauseAfterPlanning": true}} in .claude/omc.jsonc, autopilot makes the plan and then asks you before it goes on.',
            after: 'Nothing changes until you set a key in .claude/omc.jsonc or ~/.config/claude-omc/config.jsonc. Most keys are instructions that Claude can miss. The plugin enforces only maxIterations, 1 to 19: how often it sends autopilot back to work, by default 20 times. After the limit, the run is kept and you can resume it.',
            with: [
                { feature: 'autopilot-workflows', why: 'Pauses and skipped steps do not apply there: a named workflow has its own stages.' },
            ],
        },
        'autopilot-workflows': {
            does: 'Autopilot goes through the stages you saved, and OMC holds Claude at each one until it is finished. Every workflow starts with a reviewed plan and the coding. You can add ralph, a loop that works until the result is confirmed, a test stage called qa, or both.',
            when: 'You build many small features the same way and want plan, code and tests each time, in that order.',
            example: 'Save {"version": 1, "stages": ["ralplan", "execution", "qa"]} as plan-build-qa, then run /oh-my-claudecode:autopilot --workflow plan-build-qa add a search box.',
            after: 'Every stage uses paid model time. Claude cannot finish before the last stage is done; /oh-my-claudecode:cancel ends the run. It needs Linux with the flock program. You write workflows under autopilot.workflows in .claude/omc.jsonc or ~/.config/claude-omc/config.jsonc; only four fixed stage lists are allowed.',
            with: [],
        },
        'event-watch': {
            does: 'You get a chat message when something happens in a project: a new commit, another branch, or no new output for 10 minutes in tmux, a program that keeps terminals running. If you ask for it, the watcher also reports pull requests and automatic checks on GitHub.',
            when: 'A long build runs in a terminal, and you want to know that it has gone quiet without looking at it.',
            example: 'omc event-watch start --gh my-team/shop watches the current project, your tmux terminals and the GitHub repository my-team/shop.',
            after: 'Commit titles and terminal lines with keywords you set go to the chat. Run omc event-watch stop before turning this off: later the command is refused while the watcher runs on. After a computer restart, start it again. It needs git, notifications enabled in ~/.claude/.omc-config.json and, for --gh, gh, signed in.',
            with: [
                { feature: 'telegram', why: 'One way to get the messages. Discord, Slack, Feishu or a webhook work too.' },
            ],
        },
        'autoresearch-loop': {
            does: 'Claude stays with an autoresearch run for longer. In this mode it improves something in rounds and measures each round with a test you set. OMC already sends Claude back once after each message of yours; now it does so up to three more times in every round.',
            when: 'You leave autoresearch running overnight and find in the morning that it stopped after two rounds.',
            after: 'More rounds use more tokens. The run needs a time limit that has not passed; without one, nothing changes. Claude may still stop after /oh-my-claudecode:cancel, at a usage limit, or while ralph, autopilot or ultragoal is active. A run with no activity for two hours counts as abandoned.',
            with: [],
        },
        'bg-task-limit': {
            does: 'Claude cannot start more work in the background than you allow. Commands and helper agents that run beside the conversation are counted together for each session. At the limit the next one is refused, and Claude is told how many are running.',
            when: 'Claude starts ten agents at once, and your computer slows to a crawl.',
            example: 'With {"permissions": {"maxBackgroundTasks": 3}} in .claude/omc.jsonc, the fourth background task is refused.',
            after: 'Nothing is limited until you set a number from 1 to 50. A finished command can keep its place until Claude ends its turn, so a refusal may come a little early. Commands moved to the background later and agents resumed with a message are not counted. Works only with the OMC plugin.',
            with: [],
        },
        'report-metric': {
            does: 'You see numbers from the work as small bar charts, for example test times before and after a change. Claude and its agents get a tool for this, report_metric, and decide themselves when to use it. The charts stand in the OMC status line at the bottom of Claude Code.',
            when: 'Claude compares four versions of a function, and you want the timings at a glance.',
            after: 'Charts stay hidden until "metrics": true is set under omcHud.elements in the settings.json of Claude Code. The tool appears after you restart Claude Code. A chart holds up to 8 values and leaves the status line after 30 minutes at the latest unless it is updated. Works only with the OMC plugin.',
            with: [
                { feature: 'hud', why: 'Needed: the charts are shown only in this status line.' },
            ],
        },
        'change-window': {
            does: 'Claude learns at the start of a session that commits and pushes are blocked right now, and until when. The blocked hours are a schedule that you set up for the project with omc change-window install. The note also counts the changes that were refused and still wait.',
            when: 'Nobody may change the code on Friday evening, and Claude finds out only when its commit is refused.',
            example: 'omc change-window install --window "fri 16:00-24:00" --tz Europe/Berlin blocks commits and pushes from Friday 16:00 to midnight.',
            after: 'This switch only shows the note, and without a schedule it shows nothing. The install command does the blocking, with or without this switch, and your own commits are refused too. It changes the git hook settings of the project; omc change-window uninstall restores them. The note needs the OMC plugin.',
            with: [],
        },
        cron: {
            does: 'Your script runs at the times you set, also when Claude Code is closed, and its output arrives as a chat message. If it prints nothing, you hear nothing; if it fails, you get an alert. A job can also have Claude read the output and write an answer.',
            when: 'You want a message in the morning, but only if the disk is nearly full.',
            example: 'omc cron add --name disk --cron "0 8 * * *" --script .omc/cron-scripts/disk.sh --platform telegram runs disk.sh every day at 8:00.',
            after: 'Jobs keep running after you turn this off, so remove them first with omc cron remove. Output goes to Telegram, Discord, Slack or a webhook you have connected; --deliver local keeps it, and any alert, in a file. Having Claude read it (--prompt-file) costs money and requires an end date and two spending limits.',
            with: [
                { feature: 'telegram', why: 'One way to receive the output. Discord, Slack or a webhook work too.' },
            ],
        },
    },
    options: {
        'omc-jsonc:autopilot.skipQa': 'For people whose project is tested elsewhere, for example on GitHub. Autopilot saves time, but code that does not build can reach you. A command for Claude that no hook checks; it does not apply to named workflows.',
        'omc-jsonc:autopilot.skipValidation': 'For small changes that you read yourself. It saves the model time of three reviewers, who look at completeness, security and code quality. A command for Claude that no hook checks. Named workflows ignore it.',
        'omc-jsonc:autopilot.pauseAfterExpansion': 'For vague ideas: you can correct a misunderstanding before planning. With nobody to answer, the run ends and /oh-my-claudecode:autopilot resumes it. With --workflow the pause is skipped; the run says so at start and in the report.',
        'omc-jsonc:autopilot.pauseAfterPlanning': 'For those who read the plan before files change. With nobody to answer, the run ends there; /oh-my-claudecode:autopilot picks it up. An instruction, not a lock. With --workflow it is skipped; the run says so at start and in the report.',
    },
};
