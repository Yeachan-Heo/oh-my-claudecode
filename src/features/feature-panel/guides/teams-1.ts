import type { GuideFile } from '../types.js';

export const guide: GuideFile = {
  bundles: {
    'team-run': {
      does: 'Several AI programs work on one job at once, such as Claude Code, Codex or Gemini, each in its own terminal pane. Put each part of the job on its own numbered line, and each worker gets one. OMC warns you when the computer is busy or two workers edit one file, and counts results.',
      when: 'A job has three separate parts, such as tests, docs and a bug fix, and you want them done at the same time.',
      after: 'omc team works even with this bundle off. Every worker uses up your subscription or API credit. Keep team steps in order acts only in the skill /oh-my-claudecode:team: it refuses the final check while tasks are open. Check readiness after a team run, off at first, tests whether the files the final report names exist.',
      youNeed: 'tmux, a program that keeps terminals running (psmux on Windows), and the command-line program of each worker, installed and signed in. Workers use Claude Code unless you name another.',
    },
    'team-delivery': {
      does: 'You choose how the work of omc team comes back to you. Either each worker opens a pull request, a proposed change on GitHub that you review and merge, or OMC merges every worker commit into your current branch while the team runs.',
      when: 'Three workers change one project at the same time, and their edits should not overwrite each other in one folder.',
      after: 'The start is refused while the project has uncommitted changes, or when both ways are on. Each worker gets its own copy of the project (a git worktree). With Claude the start may fail there: run claude once in that folder, trust it and start again. A task may also start from the finished work of another task.',
      youNeed: 'A git project. Pull requests need the GitHub program gh, signed in, and a remote named origin. Automatic merge needs a branch other than main or master.',
    },
    'team-worker-safety': {
      does: 'You can be surer which programs your team workers really start. OMC refuses a worker whose program other users of the computer can change, or that would come back from a temporary folder. Read-only questions to Claude or Codex run without MCP servers, their extra tools.',
      when: 'You run teams on a computer that other people use too, and want to be sure which programs your workers really start.',
      after: 'A worker whose program fails a check does not start. Workers can still edit files and run commands without asking. To hold reviewers to reading, turn on Read-only team roles. To keep workers away from your other files, run them in containers. On Windows the program file is not checked.',
      youNeed: 'A working omc team. The optional containers need Docker or Podman and an image with the worker program, git and omc.',
    },
  },
  features: {
    'runtime-v2': {
      does: 'Keeps omc team working. Runtime v2 is the part of OMC that opens the workers\' terminal panes, hands out the tasks and closes everything at the end. The older version 1 can no longer start a team.',
      when: 'omc team answers team_start_unsafe_runtime_v1 and no worker appears, because this switch was turned off at some point.',
      after: 'There is nothing to do unless someone turned it off with OMC_RUNTIME_V2=0. Every start of omc team is then refused before a pane opens, and so is automatic merging. The skill /oh-my-claudecode:team still works with Claude helpers, because they do not use this part.',
      with: [],
    },
    'host-load-gate': {
      does: 'Checks the computer before omc team opens any worker. When the processor is overloaded or memory is nearly used up, mode warn prints one line and starts the team, and mode enforce refuses the start.',
      when: 'A build and two sessions are already running, and five more workers would slow the computer to a crawl.',
      example: 'In mode enforce with almost no free memory, omc team ends with host_load_gate_refused and the reason. Nothing was opened, so you can simply try again later.',
      after: 'Only the start is checked; a running team is never stopped. The limits are a processor load above 80% of the cores and less than 256 MB of free memory. OMC_HOST_LOAD_THRESHOLD and OMC_FREE_MEMORY_THRESHOLD change them. On Windows the load always reads as zero, so only memory counts.',
      with: [
        { feature: 'team-ops', why: 'Its maxAgents sets the largest number of workers, however idle the computer is.' },
      ],
    },
    'worker-lean-start': {
      does: 'Each Claude worker of omc team begins with less text to read. OMC leaves out what is meant for your own session, such as update notices, automatic memory, the wiki index, the list of unfinished tasks and the map of the code.',
      when: 'You start five workers for one small job, and each of them first reads the same long introduction.',
      after: 'Workers are not told about unfinished tasks and get no code map at the start, so a worker may search a little longer for a file. Project memory, your notes and the safety checks stay. It needs OMC installed as a plugin. Your own session, Codex, Gemini and other programs are not affected.',
      with: [],
    },
    'team-phase-guard': {
      does: 'Stops two mistakes in the skill /oh-my-claudecode:team. The final check cannot begin while a task is still open, and the run cannot go on fixing without end. A fix round is one return to repair what the check found.',
      when: 'The team says it is checking the result while two of its helpers are still writing code.',
      example: 'Two tasks are in progress and Claude tries to move on to the check, called team-verify. The move is refused, and the run stays in its current step.',
      after: 'With the switch set to 1, a fix round past max_fix_loops (3 if unset) marks the run as failed. Raising max_fix_loops mid-run needs fix_loop_override_reason from the user or lead. When there is no task list and no task counts, the open-task check is skipped with a note. Teams started with omc team are not checked.',
      with: [
        { feature: 'guards-sentinel', why: 'Checks the claims at the end of the run; this one watches the steps before it.' },
      ],
    },
    'team-track-record': {
      does: 'Keeps a count for every pair of AI program and role, such as Codex as critic: tasks finished, tasks failed and total time. A role is the kind of work a worker gets, for example executor for writing code or critic for reviews.',
      when: 'After a month of mixed teams you want to know whether Codex or Gemini finishes more of its reviews.',
      after: 'The counts do not change who gets which task, and no OMC screen shows them. You open team-track-record.json in the folder .omc/state of the project. Only omc team is counted, from the next start on. A finished task is not proof of good work. If the file is damaged, the next team does not start.',
      with: [
        { feature: 'team-routing', why: 'There you choose the program for each role, for example by these counts.' },
      ],
    },
    'team-history': {
      does: 'Keeps a record of each closed omc team: its workers and their branches, its tasks with titles and outcomes, and when and why it closed. omc team list and show read the records, so a closed team can still be looked up after its state files are gone.',
      when: 'You shut a team down and want to look up later which worker had which branch, or why one task failed.',
      after: 'Only a team that closes with OMC_TEAM_HISTORY=1 set gets a record, so set it before omc team shutdown. Descriptions and messages are not stored; titles and outcomes of up to 200 tasks are. Only the 50 newest records of a project are kept. A failed write is reported and the team still closes.',
      with: [],
    },
    'file-locks': {
      does: 'Tells Claude who else is working on a file. The first edit marks the file as taken. When another Claude agent or session in the same project folder writes to it, that one gets a line with the holder, its session, its branch and the time.',
      when: 'Two Claude sessions work in one folder, and the second is about to overwrite what the first wrote a minute ago.',
      example: 'omc locks list shows which files are taken and by whom. omc locks release src/app.ts --force frees one by hand.',
      after: 'It only warns, once per file: the edit goes on. A mark ends 10 minutes after the last write to that file, or when its session ends. Workers with their own copies of the project (git worktrees) do not see each other. Edits by Codex, Gemini and other programs are not noticed. It needs OMC installed as a plugin.',
      with: [
        { feature: 'team-ops', why: 'Its worktreeMode gives each worker its own copy, so they cannot overwrite each other.' },
      ],
    },
    'guards-sentinel': {
      does: 'Makes Claude back up its final report. At the end of the skill /oh-my-claudecode:team it lists the files it changed and the checks it ran. The command omc factcheck tests that list, for example whether the files exist, and Claude reports what failed.',
      when: 'The team announces success, and later you find that a file it mentioned was never written.',
      after: 'It does not prove that the tests passed: by default it checks that the listed files exist and that OMC\'s own folders were left alone. Earlier runs count too: if fewer than 60% were clean, the answer is not ready. The skill asks Claude to do this, but no program forces it. omc team does not run it.',
      with: [],
    },
    'team-ops': {
      does: 'Sets the defaults for new teams in a config file: the largest number of workers, the AI program used when you name none, a separate copy of the project for each worker, and the program that holds their terminals (tmux or herdr).',
      when: 'You always work with Codex and never want more than four workers on your laptop.',
      example: 'Put {"team":{"ops":{"maxAgents":4,"defaultAgentType":"codex"}}} in ~/.config/claude-omc/config.jsonc. omc team 6:codex "fix the tests" is then refused.',
      after: 'This panel cannot turn it on: you edit that file, or .claude/omc.jsonc in one project. Without it a team has at most 20 workers, 3 when you give no number, all in one shared folder. Separate copies (worktreeMode) need a project with no uncommitted changes. costMode works only in the team skill, not in omc team.',
      with: [],
    },
    'team-runtime': {
      does: 'Helps when workers do not start, miss a message or leave programs running. Each option below changes one detail of how omc team starts, watches or closes its workers. Longer waiting times are set with variables.',
      when: 'On a slow computer omc team gives up on a worker that would have been ready a few seconds later.',
      example: 'Run OMC_TEAM_READY_TIMEOUT_MS=90000 omc team 2:claude "fix the tests". OMC now waits up to 90 seconds for a worker to be ready, not 30.',
      after: 'There is no single switch, and a team that runs well needs none of this. You can turn on the options here. Waiting times for the start of workers you write yourself in the env block of ~/.claude/settings.json. omc team reads them there, also in your own terminal; a value set in the terminal wins.',
      with: [],
    },
    'team-routing': {
      does: 'Gives each kind of work to the AI program you want for it. For every role, such as executor, critic or writer, you name a program (Claude, Codex, Gemini and others), a model and, for Codex, a second account.',
      when: 'Claude should write the code and Codex should review it, every time, without you typing it in each command.',
      example: 'Put {"team":{"roleRouting":{"critic":{"provider":"codex"}}}} in ~/.config/claude-omc/config.jsonc. Then omc doctor --team-routing tells you whether Codex is found.',
      after: 'A configured role, even one guessed from the task text, beats the program you type. The role\'s program gets the task, can read your project and its maker bills you. If it is not installed, the team does not start; OMC never switches to Claude by itself. Set it by hand; accounts go in your own config.',
      with: [
        { feature: 'team-custom-providers', why: 'Adds AI programs that OMC does not know, so that you can name them here.' },
      ],
    },
    'team-provider-hooks': {
      does: 'Codex and Cursor workers of omc team report their state through OMC status hooks in the program\'s hooks.json. Codex also reports its permission questions. Without the hooks, OMC reads Codex turns from the conversation record and the rest from the screen.',
      when: 'You run Codex or Cursor workers and want a finished Cursor turn or a Codex permission question reported exactly, not read from the screen.',
      example: 'Run omc team hooks install codex, or omc team hooks install cursor, and answer y. For Codex, omc team hooks status then prints trusted.',
      after: 'Codex is asked to trust the hooks; if it refuses, hooks.json is restored. Cursor has no such step. Remove them with omc team hooks remove codex or omc team hooks remove cursor; the script copy stays. On Windows node must be on PATH. Starting a team never changes hooks.json.',
      with: [],
    },
    'team-custom-providers': {
      does: 'Adds your own AI program to those that omc team can start. In your config file you give it a name, the command to run and its options for the prompt and the model. Then you use that name like codex or gemini.',
      when: 'Your company has its own command-line assistant, and it should work next to Claude in a team.',
      example: 'With {"team":{"customProviders":{"acme":{"binary":"acme-ai","launchArgs":["--auto"]}}}} in the config you can run omc team 1:acme "check the docs".',
      after: 'The program runs with your rights and may send the task to its maker. A mistake in the entry stops the start with a message. The entry belongs in ~/.config/claude-omc/config.jsonc; in a project file it is an error. The command must be one your terminal finds by name. Strict security mode refuses such workers.',
      with: [
        { feature: 'team-routing', why: 'Lets you give a role to your program, so you do not name it in each command.' },
      ],
    },
    'team-pr-flow': {
      does: 'Each worker hands in its work as a pull request, a proposed change on GitHub. It works in its own copy of the project, sends its branch to GitHub and gives you the link. A worker that changed files cannot finish its task without that link.',
      when: 'You want to read what each worker did, one change at a time, before any of it reaches your branch.',
      example: 'On a clean branch run omc team 1:claude "add tests for the login form". The worker opens a pull request against the branch you are on.',
      after: 'Claude workers are refused gh pr merge and any push except of their own branch; other programs are only told not to merge or push your branch. It needs the GitHub program gh, signed in, a remote named origin and git 2.31 or newer. If gh fails, the worker reports its task as failed.',
      with: [
        { feature: 'team-stack-base', why: 'Lets a worker build on the finished work of another before that is merged.' },
        { feature: 'team-container', why: 'In a container a worker is not held to pushing only its own branch.' },
      ],
    },
    'teams-auto-merge': {
      does: 'The workers\' changes appear in your branch while they are still working. OMC commits what each worker writes, merges it into the branch you started from and passes it on to the other workers.',
      when: 'The workers build parts that depend on each other, and each needs the latest code of the others.',
      example: 'git switch -c team-work, then omc team 2:claude --auto-merge "add a search page". The option --auto-merge does the same for one team without this switch.',
      after: 'Nobody reviews a change before it is in your branch, and files a worker leaves are committed too, except ignored ones. A start on main or master is refused. When changes clash, the merge waits; the only note is in .omc/state/team/<team-name>/leader/inbox.md. omc team shutdown <team-name> stops merging.',
      with: [],
    },
    'team-stack-base': {
      does: 'Lets a second task build on the first without waiting for a merge. When a task names an earlier one, its worker\'s copy of the project is moved to the commit where that task ended, before the worker begins.',
      when: 'One worker adds a database table, and the next has to write code that uses it.',
      after: 'Nothing changes until a task names its base in base_task_id and depends_on; Claude can do that with omc team api. Each worker also needs its own branch. If the first worker left uncommitted changes, the second task is refused. It also turns on omc stack status, which checks a chain of pull requests with gh.',
      with: [
        { feature: 'team-pr-flow', why: 'Gives each worker the branch of its own that this needs.' },
        { feature: 'teams-auto-merge', why: 'Also gives each worker its own branch, and merges the work for you.' },
      ],
    },
    'team-read-guard': {
      does: 'Holds reviewers to reviewing. A Claude worker of omc team whose reading role you name in the command can read and search, but not change your files. These roles are analyst, architect, code-reviewer, critic, document-specialist, explore and security-reviewer.',
      when: 'You ask a team for a review, and the reviewer starts to repair the code on its own.',
      example: 'With guarded permissions, omc team 1:claude:critic "review the login code" starts a worker that reads and reports, but cannot edit the code.',
      after: 'The option Permissions of team workers turns it on. It limits writing workers too: npm test is refused unless your rules allow it. A worker whose role OMC only guesses from the task text is not held to reading. Codex reviewers can still edit. It needs OMC installed as a plugin.',
      with: [
        { feature: 'restricted-surface', why: 'Set to off, it gives these workers back the MCP servers they lose here.' },
      ],
    },
    'restricted-surface': {
      does: 'Gives a run that should only read fewer ways to reach outside. With omc ask --read-only, Claude and Codex then start without MCP servers, add-ons that connect an AI to other services. Codex also loses web search and its helper agents.',
      when: 'You ask Codex for a second opinion on private code, and it should not search the web or use your connected services.',
      example: 'omc ask codex --read-only "is this login code safe?" is answered from your files, without a web search.',
      after: 'A question that needs the web or a connected service gets a poorer answer. Codex does not run if its config cannot be read, and MCP servers from a project\'s own Codex config stay on. Gemini is not limited. For team workers it matters only in reading roles with guarded permissions, where it is on unless you turn it off.',
      with: [
        { feature: 'team-read-guard', why: 'Its guarded mode is what makes this apply to team workers.' },
      ],
    },
    'worker-binary-attest': {
      does: 'Refuses to start a worker whose program someone else could have replaced. OMC checks who owns the program file and its folders and who may write to them. Just before the start it checks that the file is still the same one.',
      when: 'You run teams on a shared server, and nobody else there should be able to swap the codex command for another program.',
      after: 'A harmless setup can fail too, for example a program in a folder that a whole group may write to. The error worker_binary_attestation_failed then names the reason. The check does not tell you whether the program itself is good. On Windows nothing is checked. With containers, Docker or Podman is checked instead.',
      with: [
        { feature: 'worker-descriptor-trust-check', why: 'Also refuses saved starts from temporary folders, whoever owns the file.' },
      ],
    },
    'worker-descriptor-trust-check': {
      does: 'Stops a worker from coming back with a program from a temporary folder, where any user can put files. OMC saves how each worker was started so that it can start it again. A saved command that points to such a folder is refused.',
      when: 'A worker crashes on a shared computer, and OMC is about to start it again from its saved command.',
      after: 'A second check only: without it, OMC still refuses temporary folders when it looks up a program, and brings a worker back only with the program it finds now. The folders are /tmp, /var/tmp and /dev/shm, on a Mac also /private/tmp and /private/var/tmp. Windows temporary folders are not covered.',
      with: [
        { feature: 'worker-binary-attest', why: 'Checks who can change the program, wherever it is stored.' },
      ],
    },
    'team-container': {
      does: 'Keeps workers away from the rest of your files. Each runs in a container, a closed environment made by Docker or Podman. It sees the project, the team\'s own files and folders you add. What it installs inside is gone when it ends.',
      when: 'Workers run commands without asking, and a wrong one must not reach your home folder.',
      example: 'With OMC_TEAM_CONTAINER_IMAGE set to my-worker, run OMC_TEAM_CONTAINER_ENV=ANTHROPIC_API_KEY omc team 1:claude "fix the tests". The worker gets that key.',
      after: 'No team starts until OMC_TEAM_CONTAINER_IMAGE names a local image with the worker\'s program, git and omc. Install that program here too. Logins stay outside: pass API keys by name. Workers can still use the network, edit the project and set git to run code here; see Hide git from container workers. Not for Windows.',
      with: [
        { feature: 'team-pr-flow', why: 'Its limit on pushing does not reach into a container.' },
      ],
    },
    'agent-cli-updates': {
      does: 'At most once a day, OMC looks up the newest version of each agent program a team used in the last 30 days, such as Codex or Gemini, and compares it with the installed one; an agent the last check did not cover is checked at once. The status line names what is behind.',
      when: 'You start teams with Codex or Gemini and want to hear about a newer release without checking each program by hand.',
      example: 'Codex 0.180.0 is published and 0.177.0 is installed, so the status line shows: codex 0.180.0 (installed 0.177.0).',
      after: 'Run omc update --agents to update the programs that are not running. The check runs after a team or session start, at most once a day, and at once for an agent the last check did not cover. A program no longer installed drops off the list. An unreadable source keeps the last answer. Claude Code is not checked here.',
      with: [],
    },
  },
  options: {
    OMC_AGENT_CLI_AUTO_UPDATE: 'Off unless OMC_AGENT_CLI_AUTO_UPDATE=1 is set together with OMC_AGENT_CLI_UPDATE_CHECK=1. Then an out-of-date agent program that is not running is updated after the check finds it. On Windows only the install command is printed.',
    OMC_HOST_LOAD_GATE_DISABLED: 'For a start that must go through although the check is set to refuse. Set OMC_HOST_LOAD_GATE_DISABLED=1 in your terminal; any value counts, even 0. Remove it afterwards, or no later start is checked.',
    OMC_KEEP_TEAMS_AFTER_RESTART: 'Off by default, unless OMC_RECOVER=1 is set: then an unset or empty value keeps the team, so omc recover can resume it. Set it to 1 and the cleanup of an old session keeps its team during a shutdown (Linux with systemd only) and after it has restarted. Any other set value, such as 0, shuts the team down. On macOS and Windows only the after-restart case applies.',
    OMC_PANE_RULES_UPDATE: 'Set it to 1 and a team with a non-Claude worker downloads pane-rules.json from the GitHub release pane-rules-v1 of Yeachan-Heo/oh-my-claudecode, at most every 4 hours. Nothing of yours is sent: no token, no project data.',
    OMC_TEAM_ACP: 'For teams whose workers should talk over an ACP session. Set a list such as gemini,codex before omc team starts. Unset or 0 keeps every worker as its own CLI. A worker whose launch needs what only its own CLI gives stays that way.',
    OMC_TEAM_ALLOW_KILL_CURRENT_SESSION: 'For people who work inside the team\'s own tmux session and want cleanup to close it. Your terminal there closes as well, with everything that runs in it. Off, cleanup refuses to end the session you are in.',
    OMC_TEAM_AUTO_INTERRUPT_RETRY: 'On by default, and only for teams in the terminal app cmux. A message left unsent in the input line of a busy worker is sent once more when the worker is free. Turn it off if you want to send such messages yourself.',
    OMC_TEAM_MAIL_RETRY: 'Off by default. Set to 1 and OMC resends a team message when the pane did not take it and the cause can clear. Only in omc team wait and omc team status, for workers and the leader. A message that may have reached the pane is never resent.',
    OMC_TEAM_LEADER_DRAFT_GUARD: 'On by default with OMC_TEAM_MAIL_RETRY=1, for teams in tmux. A message waits while your text is unsent; omc team wait and omc team status send it later. After 10 minutes you get one notice. Set 0 to get messages at once.',
    OMC_TEAM_KILL_PANE_TREE: 'Turn it on if test servers or other programs keep running after a team has ended. OMC then ends every program started in the tmux pane of a worker before it closes the pane, also one you wanted to keep.',
    OMC_TEAM_NO_RC: 'Turn it on if .bashrc or .zshrc slows or breaks the start of workers. OMC then does not load it again in the start command. The pane\'s own shell may still read it first (zsh always does). What only that file sets may be missing.',
    OMC_TEAM_PREFLIGHT: 'Off by default. Set OMC_TEAM_PREFLIGHT=1 to check a team before any pane opens and refuse a start that would fail, such as Claude workers under the root account. To skip one check, list its code in OMC_TEAM_PREFLIGHT_SKIP.',
    OMC_TEAM_LEADER_NUDGE_DEAD_WORKERS: 'Turn it on if omc team status tells you to keep waiting although the AI programs have ended and only their panes are open. When no program is left running, the advice becomes to start a new team or bring the workers back.',
    OMC_TEAM_SERVER_DISABLE_AUTOSTART: 'Only for people who once added the old team MCP server to their settings by hand. The server no longer starts, so Claude loses its team tools. The command omc team does not need it.',
    OMC_TEAM_PHASE_STRICT_FAILURES: 'For people or scripts that watch the state of a team. When no work is left and a task has failed for good, the team counts as failed even if other tasks succeeded. Off, it can go on showing that it is working or fixing.',
    OMC_TEAM_STRICT_MANIFEST_READ: 'For people who look for the cause of damaged team files. OMC keeps two files about each team. With this on, commands for the team stop with an error when manifest.json is damaged. Off, OMC goes on if config.json is sound.',
    OMC_TEAM_TASK_FAILURE_LIMIT: 'For teams that repeat a failing task. Set 1 to 100 before omc team starts: that many failures stop retry, wait, status, leader message and claim-task. 0 turns the limit off; failures still count. Unset: 3 failures stop all but claim-task.',
    OMC_TEAM_WORKER_PERMISSIONS: 'guarded gives Claude and Codex workers fixed limits and refuses the rest without asking; team.workerAllow in your config allows Claude more. probe uses your own permission rules, if you have any. Other programs keep full rights.',
    OMC_TEAM_WORKER_NOTIFY: 'On by default: each team worker sends its own start, idle, stop and end notices. Off, the leader passes OMC_TEAM_WORKER_NOTIFY=0 to its workers and they stay quiet on those four. Questions and approval requests still reach you.',
    OMC_TEAM_WORKER_REPORTS: 'Off by default. Set it to 1 to learn that a usage limit or login problem stopped a Claude worker. The leader gets one message (plugin only). A Claude worker that ends its turn on an open task without reporting is reminded once.',
    OMC_TEAM_CONTAINER_MASK_GIT: 'For work you do not trust. Workers in containers cannot change git\'s folder or the hooks in it, scripts git runs here. Hooks kept in the project (.husky) stay writable. They cannot commit, so do not use it with pull requests or auto-merge.',
  },
};
