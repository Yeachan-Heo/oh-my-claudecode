import type { GuideFile } from '../types.js';

export const guide: GuideFile = {
  bundles: {
    'ultragoal-review': {
      does: 'A long job counts as finished only after two review agents have approved the code as it is now. This is for ultragoal, the OMC mode that splits a big job into goals. This bundle also checks the plan for errors and refuses to add goals to a plan that one /goal has closed.',
      when: 'You leave Claude on a job of many steps and do not want it to call the work finished on its own word.',
      after: 'If a reviewer objects or the code changes after the review, the last goal stays open and the review runs again, which uses tokens. Questions during a run are only logged, unless you turn on Let a stuck ultragoal stop. Reviews after every goal and the guard for your ratings stay off until you choose them.',
      youNeed: 'A project in git, and OMC installed as a Claude Code plugin, because the plugin records the reviews.',
    },
    'ralph-runs': {
      does: 'Claude works on a task in new sessions until your checks pass. You start it with omc ralph loop. In each round one session does the work and a second one reviews it. When the reviewer accepts, OMC runs the check commands from your task file, and all of them must succeed.',
      when: 'A task is too long for one conversation, and your tests can tell whether it is done.',
      after: 'Turning this bundle on starts nothing. By default a loop runs up to 20 paid sessions, and --max-iterations can double that. Workers edit files without asking. Off at first: Check Ralph\'s claims before it ends, Skip repeated Ralph checks, Related tests only while stories remain, and Your settings in unattended runs.',
      youNeed: 'The claude program, and a file prd.json in the project with the task and its check commands (feedbackCommands). Without them, or before you approve them with --approve, the loop does not start.',
    },
    'graph-flows': {
      does: 'Your step-by-step runs can wait, choose a path and stop cleanly. Such a run is called a graph: a file of steps that OMC works through. A step can wait for a time, for GitHub or for your answer, and its output can choose the next step. An interrupted run also stops its commands.',
      when: 'You want one run to build, test, wait until you approve the server name and then publish.',
      after: 'Questions go out through your notification channels, but you answer them with a command, not in the chat. Graphs that use none of this run as before. Skipping steps by a condition, running them in containers and deleting old runs stay off until you choose them.',
      youNeed: 'Linux or macOS: OMC graphs do not run on Windows. A graph file; /oh-my-claudecode:graph-design writes one with you. Waiting for GitHub also needs gh, signed in.',
    },
    'stuck-agent': {
      does: 'Claude gets a note when it repeats the same call three times, or when its calls keep bringing results it has already seen. In long OMC runs it is also told to finish one whole piece of work after two rounds without progress. A new tool lets an agent say that it is stuck.',
      when: 'You come back after an hour and find that Claude has been trying the same thing the whole time.',
      after: 'Nothing is refused: Claude can ignore the notes. You see the one about repeated results, and a wait line while a helper agent runs. When an agent reports that it is stuck, the report stays in a file unless you turn on the agent-stuck event in your notifications.',
      youNeed: 'OMC installed as a Claude Code plugin.',
    },
    'unattended-runs': {
      does: 'The computer does not fall asleep while a Claude session is working. When you open a new session, Claude is told about long runs that a crash left marked as active, so you can continue or cancel them. It can also resume work after a usage limit or a restart.',
      when: 'You start a long task in the evening and want to find it finished, not cut short because the laptop went to sleep.',
      after: 'Closing the lid can still sleep it. Abandoned-run reports stay on. Off at first: Resume after a usage limit, Keep daemons up to date, Reopen long runs after a restart, Wait for quota in team workers, Clean up abandoned teams, Repeat problems nobody confirmed, and Approve exact requests in advance, skipping prompts.',
      youNeed: 'OMC installed as a Claude Code plugin, and the system tool that prevents sleep: caffeinate on macOS, systemd-inhibit on Linux, PowerShell on Windows.',
    },
  },
  features: {
    'ultragoal-strict-gate': {
      does: 'An ultragoal run can close only when OMC itself has recorded two approvals: from the code-reviewer agent and from the architect agent. Without this, Claude\'s own statement that the reviews passed is enough. Ultragoal is the OMC mode that splits a big job into goals.',
      when: 'An earlier run ended with "reviewed and approved", and you could not find any review.',
      after: 'The approvals must be for exactly the code you have now. Any later change, even a commit, means a new review, which uses tokens. Claude\'s file tools cannot write the records. OMC_ULTRAGOAL_STRICT_REVIEWERS=critic asks for the critic agent instead of the two. Needs a project in git and OMC installed as a plugin.',
      with: [
        { feature: 'ultragoal-boundary-review', why: 'Asks for the same approvals after every goal, so with it you do not need this one.' },
      ],
    },
    'check-queue': {
      does: 'Commands that you start with omc queue run wait for a free check slot on this computer, then run. Every session shares the slots, so full test suites started at once take turns. With OMC_CHECK_QUEUE=1, heavy test, build and type-check commands Claude runs wait too.',
      when: 'Several Claude sessions or terminals run test suites or builds on the same computer at the same time, and the machine slows down or runs out of memory.',
      example: 'omc queue run -- npx vitest run waits for a slot, prints its place in line, then runs the tests. omc queue lists the slots in use and the commands that wait.',
      after: 'Unless OMC_CHECK_QUEUE=1, only omc queue run commands wait; at 1, Claude\'s heavy ones too, up to 9 minutes. A command waiting over 10 minutes starts without a slot. OMC_CHECK_QUEUE_SLOTS sets how many run at once; unset, one per 4 cores or 4 GiB, whichever is less. With 0, on Windows or with CI set, they start at once.',
      with: [],
    },
    'abandoned-cleanup': {
      does: 'When a session ends without closing its agent teams, the teams lose their leader and keep their workers open. OMC finds them, and the programs the session started and left running, and tells you at the next session start.',
      when: 'A Claude session crashed or was closed during a team run, and the team\'s workers are still open on this computer.',
      after: 'Off at first. report only lists them, in omc doctor processes; programs need OMC_PROCESS_REGISTRY=1. stop sleeps an idle team, keeping its reports, tasks and worktrees, and stops an orphaned program. Busy or unknown ones are never stopped. OMC_ABANDONED_GRACE_MINUTES: 5 to 1440 minutes, else 30. Windows: report only.',
      with: [],
    },
    'ultragoal-inspect': {
      does: 'You get the command omc ultragoal inspect. It compares the plan of an ultragoal run, the OMC mode that splits a big job into goals, with the log of what happened. It lists where the two disagree, for example a goal marked complete that the log does not confirm.',
      when: 'A crash ended a long run, and you want to know whether its saved plan can still be trusted.',
      example: 'Run omc ultragoal inspect in the project. It prints what it found and ends with exit code 1 if there is anything, so a script can use it too.',
      after: 'The command repairs nothing and uses no tokens. If the project has several plans, name one with --plan-id.',
      with: [],
    },
    'ultragoal-ask-guard': {
      does: 'During an ultragoal run Claude should decide for itself. This writes down every question it asks you without first recording what blocks it. With one more option such a question is refused. Ultragoal is the OMC mode that splits a big job into goals.',
      when: 'You come back to a run after two hours, and it has been waiting since the first minute for an answer about a file name.',
      after: 'On its own it refuses nothing, and every question still reaches you. With OMC_JEV_STOP_PROGRESS=1 Claude must first record what blocks it and may then ask one question; that option also lets a run stop at the seventh try without progress. Helper agents are not checked. Needs OMC installed as a plugin.',
      with: [
        { feature: 'jev', why: 'Holds the option Let a stuck ultragoal stop, which turns the log into refusals.' },
      ],
    },
    'ultragoal-append-guard': {
      does: 'Claude gets an error when it adds a goal to an ultragoal plan that one /goal in Claude Code closed all at once. Without this the goal is saved but never started, because OMC treats the plan as done. Ultragoal is the OMC mode that splits a big job into goals.',
      when: 'You set a /goal in your own words, and reaching it closed the whole plan. Later Claude adds one more change there, where nobody picks it up.',
      after: 'Plans are rarely closed this way: the /goal was already complete, and its wording was not the one OMC had given. A plan closed the usual way, goal by goal, still takes new ones. For more work after a refusal, start a new plan.',
      with: [],
    },
    'ultragoal-boundary-review': {
      does: 'Every goal of an ultragoal run needs the approval of the code-reviewer and architect agents before it counts as complete, not only the last one. A mistake is caught before the next goal builds on it. Ultragoal is the OMC mode that splits a big job into goals.',
      when: 'A run changes the database first, then the code, then the screens, and an error in the first step would spoil the rest.',
      after: 'Expect many more tokens: two agents review the code at each goal. If the code has not changed since the last approval, that approval still counts. OMC_ULTRAGOAL_STRICT_REVIEWERS=critic asks for one agent, the critic, instead of two. Needs a project in git and OMC installed as a plugin.',
      with: [
        { feature: 'ultragoal-strict-gate', why: 'The cheaper choice: it asks for the approvals only at the end of the run.' },
      ],
    },
    'reward-guard': {
      does: 'You can rate a goal of an ultragoal run with omc ultragoal reward, and the rating should be yours. With this on, Claude is refused when it tries to save a rating or to change decisions.jsonl, the file with the ratings. Ultragoal is the OMC mode that splits a big job into goals.',
      when: 'You rate Claude\'s work to compare runs, and a rating that Claude gave itself would spoil the comparison.',
      after: "It reads only the text of a call. A script that Claude wrote earlier, or a file name put together while a command runs, gets past it. Even without it, the command that saves a rating does not run from Claude's Bash tool, only in your own terminal. Needs OMC installed as a plugin.",
      with: [],
    },
    'ralph-loop': {
      does: 'You get omc ralph loop, which works on one task in rounds. A new Claude session does the work, a second one with no file-editing tools reviews it, and its notes go to the next round. The loop ends when the reviewer accepts and every check command in your task file succeeds.',
      when: 'A refactoring needs several attempts, and by the third one the old conversation is full of dead ends.',
      example: 'omc ralph loop "move the date helpers to one file" --max-iterations 3 asks you to confirm up to 6 sessions and then starts.',
      after: 'Two paid sessions a round; 10 rounds by default, at most 20. A hard cost limit set in OMC may not stop them. Workers edit files without asking. It starts only if prd.json, your task file, lists feedbackCommands that you approved with --approve; package.json scripts do not count. A worker that needs you ends the loop.',
      with: [
        { feature: 'afk-user-settings', why: 'Worker sessions then load your own settings and hooks, which they skip otherwise.' },
      ],
    },
    'guards-factcheck': {
      does: 'Before Ralph says that the work is done, it writes a list of the files it changed and the commands it ran, and OMC checks the list. A file that does not exist, or one that Ralph must not touch, fails the check. Ralph is the OMC mode that repeats work until it is verified.',
      when: 'An earlier run reported a new file that was never there, and you noticed only the next day.',
      after: 'It is an instruction to Claude, not a lock, so Claude can skip it. Whether the listed commands really ran is not checked. Runs started with omc ralph afk or omc ralph loop normally may not use this command; Ralph then reports it as a blocker.',
      with: [],
    },
    'ralph-verify-reuse': {
      does: 'Ralph spends less time on tests. If the commit and files match the last run of a check command, omc ralph verify reuses the saved result. Shared omc check results count too; build and the final full run always run. Ralph is the OMC mode that repeats work until verified.',
      when: 'Your tests take ten minutes, and Ralph starts them again although no file has changed.',
      example: 'omc ralph verify says "reused the remembered result" and names the command. omc ralph verify --fresh runs everything anyway.',
      after: 'The saved result can be wrong if a test depends on something git does not track, such as an ignored file, a server or the date. A saved failure is reused too. Once all parts of the task are marked done, every check runs for real. It does not speed up omc ralph loop. Needs a project in git.',
      with: [],
    },
    'ralph-verify-related': {
      does: 'While Ralph stories remain, omc ralph verify runs only the tests that relate to the change since the baseline. Once every story is complete, it runs each command in full, as before.',
      when: 'A long Ralph task runs its whole test suite after each story, and most of those tests never touch the code you changed.',
      after: 'A break in code that no related test covers shows up only at the end. A baseline that is missing, failing or no longer an ancestor of HEAD runs every command in full.',
      with: [{ feature: 'ralph-verify-reuse', why: 'Needs it on: without it this switch does nothing.' }],
    },
    'check-reuse': {
      does: 'omc check runs the lint, type and test checks of your change. When a command passed on the same files within the last 24 hours, omc check reports it as reused and does not start it again. A failure is never stored.',
      when: 'Your test suite takes minutes, and you run omc check again on files that have not changed since the last pass.',
      example: 'omc check prints the status reused and "same files passed" with the time. omc check --fresh runs every check again and still stores a pass.',
      after: 'Only passes are stored. The record does not see every environment variable, so a check that depends on a server, the date or ignored build output can pass here while it would fail now. Use --fresh after you rebuild ignored output such as dist/. Set OMC_CHECK_REUSE=0 to turn the reuse off.',
      with: [],
    },
    'afk-user-settings': {
      does: 'Sessions that OMC starts with nobody watching load your personal Claude Code settings, with your permissions and hooks. Without this they read only the settings of the project. It covers omc ralph afk, the workers of omc ralph loop and chains of sessions.',
      when: 'Your own hook blocks certain commands, and it should do the same in a run that works overnight.',
      after: 'Whatever your settings allow is then allowed with nobody there to stop it, and your hooks run too. Turn it on only if you trust all of them. The reviewer sessions of omc ralph loop never load them. A chain keeps the choice it was started with.',
      with: [
        { feature: 'budget-enforce', why: 'With the hard limit on, omc ralph afk refuses to start unless this is on too.' },
      ],
    },
    'graph-waits': {
      does: 'A graph, a file of steps run with omc graph run, can pause in the right place. One kind of step waits for a set time, a GitHub Actions run or a pull request. Another asks you a question. Steps that do not depend on the answer go on meanwhile.',
      when: 'The publishing step should start only after the pull request is merged and you have named the server.',
      example: 'The message with the question also holds the command for your answer. You write the answer in answer.json and run that command.',
      after: 'The question goes to your notification channels, but a chat reply is not taken as the answer. After 7 days without an answer the run fails, unless the graph sets another time or path. GitHub steps need the gh program, signed in. While this is off, graphs with such steps are refused. Graphs do not run on Windows.',
      with: [
        { feature: 'notify', why: 'Carries the question to your chat; otherwise you have to look at the run yourself.' },
      ],
    },
    'graph-output-route': {
      does: 'A step can decide where the run goes next. If its output starts with ROUTE: or SCORE: and a name, the run follows the connection with that name. So a graph, a file of steps run with omc graph run, can repeat a step or take one of two paths.',
      when: 'A review step should send the work back when it finds a problem, and on to publishing when it does not.',
      example: 'A test script prints ROUTE: fix as its first line. The graph has a connection named fix, so the run goes on there.',
      after: 'If that line is missing or names no connection of the step, the run fails. A command that prints 2000 characters or more is not read, and its error output never is. While this is off, a graph with such connections fails at that step. Graphs do not run on Windows.',
      with: [],
    },
    'graph-signal-cleanup': {
      does: 'Ctrl+C ends a graph run together with the commands it has started. If a step runs in a container or a Kubernetes pod, that is removed too. A graph is a file of steps run with omc graph run.',
      when: 'You cancel a run, and an hour later a test server it started still holds its port.',
      after: 'The run needs up to 10 seconds to end, and a little over two minutes when a container has to be removed. Then wait 30 seconds before you start the same run again; earlier it is refused. It goes on where it stopped and does not repeat finished steps. Graphs do not run on Windows.',
      with: [],
    },
    'graph-when': {
      does: 'You can give a step a condition, and the run skips the step when the condition is false. The condition asks whether an earlier step left evidence, a summary or a route. This is for graphs, files of steps run with omc graph run.',
      when: 'The step that sends a report should run only if an earlier step chose the path for reporting.',
      example: 'With "when": "products.check.hasRoute" the step runs only if the step named check has chosen a route.',
      after: 'A skipped step counts as succeeded, so a run can end well although a step never ran. Its result says "skipped: when=0". A condition sees only whether an output exists, not what it says. If it cannot be checked, the step normally runs. While off, new graphs with conditions are refused. Graphs do not run on Windows.',
      with: [],
    },
    'graph-targets': {
      does: 'The command steps of a graph run in a container that you choose and not directly on your computer. They get the files of your last commit. The container can be in Docker, Podman or a Kubernetes cluster. A graph is a file of steps run with omc graph run.',
      when: 'Your tests need Linux with certain programs, and you work on a Mac.',
      example: 'omc graph target add box --kind docker --image node:22, then omc graph run build.json --target box.',
      after: 'With Kubernetes your source code is copied to the cluster, and files a step writes there are gone for the next step. The first start is refused with uncommitted changes. The copy has no .git folder and empty submodules. Without --target steps run on your computer. Graphs do not run on Windows.',
      with: [
        { feature: 'graph-signal-cleanup', why: 'Removes the container too when you interrupt a run.' },
      ],
    },
    'graph-gc': {
      does: 'With this on, omc graph gc really deletes old runs; otherwise it only reports what it would delete. Every run of a graph, a file of steps run with omc graph run, leaves a folder with its log in the project.',
      when: 'The folder .omc/graph-runs holds hundreds of old runs that nobody will open again.',
      example: 'omc graph gc --retention-days 30 deletes finished runs that have not changed for 30 days.',
      after: 'Deleted runs cannot be brought back. Nothing happens until you run the command. It removes only runs that succeeded or failed and have not changed for 7 days; OMC_GRAPH_RETENTION_DAYS=30 makes that 30. Unfinished, active and damaged runs stay. On Windows it cannot delete anything.',
      with: [],
    },
    'loop-guard': {
      does: 'Claude gets a note when it makes the same call three times in a row, for example the same search. It gets another after eight edits of one file without a test run. In the mode stop the 20th identical call is refused and the turn ends.',
      when: 'You look at a session after an hour and see the same command forty times.',
      example: 'Claude starts npm test for the third time without a change and reads: the same Bash call 3 times in a row. Change your approach.',
      after: 'In the mode warn nothing is refused, and the notes go only to Claude. In the mode stop the session then waits for you, also when nobody is there. Your next message starts the count again. Waiting commands such as sleep and gh run watch do not count. Needs OMC installed as a plugin.',
      with: [
        { feature: 'stall-warning', why: 'Catches different calls that keep bringing the same results, which this one misses.' },
        { feature: 'report-stuck', why: 'The note then also tells the agent how to report that it is stuck.' },
      ],
    },
    'stall-warning': {
      does: 'You and Claude both get a message when six results in a row bring nothing new. The calls may all be different; what counts is that each result was already seen a short time ago. It shows you, for example, that Claude keeps going back to files it has read.',
      when: 'Claude opens the same four files again and again in a new order and never starts to change anything.',
      after: 'Nothing is refused, and the message comes once per series. A saved edit or a new result starts the count again. Results of a few characters and waiting commands do not count. The mode log only writes to a file, and nobody sees a message. Needs OMC installed as a plugin.',
      with: [
        { feature: 'loop-guard', why: 'Reacts sooner, after three calls, when the call itself is the same.' },
      ],
    },
    'report-stuck': {
      does: 'An agent that cannot go on can say so and give the reason, for example a key that was rejected, missing information or going in circles. It gets the tool report_stuck for this. OMC saves the report and can send it to your chat.',
      when: 'An agent spends the night on a key that has expired, although one message to you would have solved it.',
      after: 'You get no message until notifications work and the event agent-stuck is enabled in them. Otherwise the report only lies in stuck-reports.jsonl, and no OMC command shows it. The agent decides itself whether to use the tool, and a report does not stop the work. The tool appears after a restart of Claude Code.',
      with: [
        { feature: 'notify', why: 'Sends the report to your chat once the event agent-stuck is enabled there.' },
        { feature: 'loop-guard', why: 'Its note about a repeated call then points the agent to this tool.' },
      ],
    },
    'cadence-hint': {
      does: 'Claude is told to finish one whole piece of work when two rounds in a row saved no file and ran no test. This works in ralph, autopilot and team, the OMC modes that send Claude back to work until a job is done.',
      when: 'Every round of an overnight run ends with a status report, and no file has changed since midnight.',
      after: 'It only adds a line to the text that sends Claude back to work, and it never stops a run. In ultragoal, another such mode, the line appears only with OMC_JEV_STOP_PROGRESS=1. In any session you see a wait line when Claude stops while a helper agent runs. Needs OMC installed as a plugin.',
      with: [],
    },
    'keep-awake': {
      does: 'Your computer stays awake while a Claude session is working. Each message and each tool call keeps it awake for 15 more minutes; about 5 minutes after Claude\'s answer it may sleep again. OMC uses a tool of your system for this, such as caffeinate on macOS.',
      when: 'You go to lunch while Claude works, and your laptop usually falls asleep after ten minutes.',
      after: 'Closing a laptop lid can still put it to sleep. Claude works on behind a locked screen. On Linux you cannot suspend by hand meanwhile. One command longer than 15 minutes can still be cut off by sleep; OMC_KEEP_AWAKE_TTL_SEC=3600 makes that an hour. A message tells you if the system tool is missing.',
      with: [],
    },
    'stale-run-watchdog': {
      does: 'When you open a session, Claude is told about runs that are marked as active but have not moved for two hours, for example after a crash. It covers ralph, autopilot, team and ultragoal, the OMC modes for long work. A run that waits for your confirmation is named separately.',
      when: 'Last night\'s run died with the terminal, and this morning you are about to start a second one beside it.',
      after: 'There is no switch: it is always on when OMC is installed as a plugin. It only reports, so a run is continued or cancelled when you ask for it, for example with /oh-my-claudecode:cancel. OMC_STALE_RUN_HOURS=6 changes the two hours to six.',
      with: [
        { feature: 'recover', why: 'Can open such runs again after a restart; with it on, the report names the command.' },
      ],
    },
    wait: {
      does: 'Sessions that stopped at your Claude usage limit go on by themselves after the reset. A background program checks the limit every minute and then picks the first choice in the menu of each paused session. It works in tmux, a program that keeps terminals running.',
      when: 'The five-hour limit stops your session at two in the morning, and you want it to go on at four.',
      example: 'omc wait --start turns it on. omc wait shows the limit and whether the program runs. omc wait --stop ends it.',
      after: 'Resumed sessions use your quota with nobody watching. The program sees only sessions inside tmux and needs a Claude subscription login, not an API key. Start it before the reset, and again after a computer restart. Newer Claude Code versions may continue by themselves if the reset is under 24 hours away.',
      with: [
        { feature: 'panel-quota-wait', why: 'Adds team workers that run on the quota of another provider.' },
        { feature: 'five-hour-guard', why: 'Pauses sessions before the limit and releases them itself; omc wait feeds it usage data.' },
        { feature: 'daemon-handoff', why: 'Switches omc wait to the new version after an OMC update.' },
      ],
    },
    'daemon-handoff': {
      does: 'Background programs keep up with OMC updates: omc wait, and the detached omc event-watch and omc pr-watch daemons. Each checks that the new version loads, starts a copy with the same settings and ends. Without this they stay on the old version.',
      when: 'You leave omc wait running for weeks and update OMC in between, but the running program still has a bug that the update fixed.',
      example: 'omc wait --start runs the program in the background. After the next omc update it changes to the new version, and you do not have to restart it.',
      after: 'Restart each daemon once after you turn this on: one started without the switch never moves. If the new copy does not start, the old one keeps running. Foreground runs (omc wait --foreground, event-watch in a terminal) do not move. Session start names each daemon that has no version on record, at most once a day.',
      with: [
        { feature: 'wait', why: 'The program that this keeps up to date.' },
        { feature: 'event-watch', why: 'Its detached daemon switches to the new version too.' },
        { feature: 'pr-watch', why: 'Its detached daemon switches to the new version too.' },
      ],
    },
    recover: {
      does: 'After a restart or a crash, omc recover lists the sessions that were cut off and opens them again in the same folder. It lists sessions cut off in the middle of an answer, and sessions with an active ralph, autopilot, team or ultragoal run, the OMC modes for long work.',
      when: 'The computer restarted for an update at night, and three runs were in the middle of their work.',
      example: 'omc recover list shows the interrupted sessions. omc recover resume <session-id> opens one again in tmux and tells it to continue. Use omc recover dismiss to drop a session from the list.',
      after: 'Each resumed session uses tokens. Nothing resumes by itself unless you set up omc recover auto to run at login. Sessions started before you turned this on are unknown to it. You need tmux, a program that keeps terminals running. A mode that skips permission prompts comes back only with --allow-bypass.',
      with: [],
    },
    'panel-quota-wait': {
      does: 'A team worker that stopped because its provider\'s quota ran out goes on after the reset. OMC sees the error in the worker\'s terminal, asks the provider when the quota resets, and then types continue. A team is a group of agents, each in its own terminal.',
      when: 'Your team workers run on the plan of another provider, such as Z.ai, and stop with a quota error in the middle of a task.',
      after: 'When a worker shows a quota error, your provider key is sent to the address you set. You must set the address, a file with the key and the error codes in the shell that starts omc wait; docs/HOOKS.md has an example. It never waits for a weekly limit, and at most 3 times per worker. Each resumed worker uses quota again.',
      with: [
        { feature: 'wait', why: 'Required: its background program does the waiting and the typing.' },
      ],
    },
    'standing-consents': {
      does: 'Claude Code does not ask you about a request that you approved in advance. With omc consent grant you approve one exact thing: a full command, one file to edit or one website to read. An approval works once, unless you allow more uses, and it can expire.',
      when: 'You know that a run will need one git push tonight, and it should not wait for your click until morning.',
      example: 'omc consent grant --bash "git push origin dev" --max-uses 2 --ttl 2h lets exactly this command through twice within two hours.',
      after: 'The approved command runs with nobody looking at it. The text must match exactly; otherwise you are asked as usual. You grant approvals in a terminal outside Claude Code. OMC refuses Claude\'s attempts to write one for itself, but a script could get past that. Needs OMC installed as a plugin.',
      with: [],
    },
    escalation: {
      does: 'A problem that you or a script reported with omc escalate stays open until somebody confirms it. Claude is told about it at each session start in the project. If nobody confirms one for four hours, the next start raises it one level and sends it to your chat.',
      when: 'A nightly script reported a failed backup to the chat, and the message got lost among the others.',
      example: 'omc escalate -s high "Backup failed" reports a problem. omc escalate ack <id> confirms it and ends the reminders.',
      after: 'The problem\'s text goes to chat apps set up for notifications and switched on in that session, for example with OMC_TELEGRAM=1; otherwise it stays in the project. OMC sends a reminder only when a session starts, and at most twice per problem. omc escalate itself also works while this is off.',
      with: [],
    },
    resources: {
      does: 'Adds the command omc resources. It prints one row for each Claude Code session and team worker on this computer, with its memory, CPU use, process count and folder, the largest first. It only reads the process table, team files and claude agents --json, so no program is stopped.',
      when: 'A session or a team worker feels slow, and you want to see which one uses the memory or the CPU before you stop anything.',
      example: 'omc resources prints the table. omc resources --json prints the whole report as JSON for a script.',
      after: 'Read-only, and a detached program is not listed. It runs on Linux and macOS only; on Windows it says so and exits with code 2. CPU is measured over half a second, so it is a snapshot. A worker whose process cannot be confirmed is listed with unknown values.',
      with: [],
    },
  },
  options: {
    OMC_RALPH_LOOP_SESSION_TIMEOUT_SECONDS: 'Without it a session is ended after two hours (7200 seconds), and the whole loop stops with an error. Raise it if one round of your task takes longer, or lower it to limit the cost. 0 means no limit.',
    OMC_GRAPH_REPAIR_TORN_WAL: 'For runs that a crash cut off. The broken last line of the log is moved to a copy beside it, and the run can be read again. omc graph gc then never deletes this run while the copy is there. Works only with Delete old graph runs on.',
    OMC_LOOP_ACTION: 'After three identical calls with the same result, the next one is held. Choose Ask if you sit at the computer. Choose Refuse for runs with nobody there, since a question would leave them waiting. Works only with Notice repeated calls on.',
  },
};
