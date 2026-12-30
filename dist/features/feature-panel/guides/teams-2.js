export const guide = {
    bundles: {
        'subagent-reports': {
            does: 'Helper agents (subagents) that Claude starts hand in usable work. An OMC agent with an empty or incomplete report is sent back to finish it. Claude can reopen reports later, get named fields from tasks that ask for them, and pass an agent\'s question to you.',
            when: 'You often let several agents review or search, and some come back with one line or with nothing.',
            after: 'Agents sometimes run a little longer, because each return is another model turn; after three returns an agent may stop anyway. Only OMC\'s own agents are checked for missing parts. Reports are saved for 14 days, with known secret formats masked. Restart Claude Code to get the tools for saved reports and named fields.',
            youNeed: 'OMC installed as a Claude Code plugin.',
        },
        'session-coordinator': {
            does: 'You talk to one Claude session, and it runs the others. It starts background sessions in your projects, gives them tasks, waits for their answers, replies to their questions and stops them. Sessions you opened yourself can be added too.',
            when: 'The same change is due in four projects, and you do not want to look after four windows.',
            after: 'Each session adds to your Claude usage. The steering session can approve permission requests of the sessions it started, so you do not see all of them. It cannot start one that skips all permission checks. According to the OMC docs, parts of this are not yet tested with a real Claude Code.',
            youNeed: 'Claude Code 2.1.257 or later, your folders in OMC_COORDINATOR_MCP_ROOTS, and the tool server: omc session-coordinator setup --client claude prints the command that adds it.',
        },
        'acp-agents': {
            does: 'In the middle of a session you can have Codex, Gemini or OpenCode do a task or give a second opinion. Claude sends the task, waits and reads the answer. ACP, the Agent Client Protocol, is the common language these programs use.',
            when: 'You pay for a second coding agent and want its view without copying code between two windows.',
            after: 'Claude can start a run on its own, and your task and the code the agent reads go to its provider. By default OMC refuses file changes the agent asks about, but an agent that does not ask can still make them. Runs end after ten minutes unless Claude sets another limit. Restart Claude Code to get the tool.',
            youNeed: 'An account with the other agent, already logged in on this computer. OpenCode must be installed; Codex and Gemini are started through npx, which comes with Node.js.',
        },
        'a2a-peers': {
            does: 'Claude can hand a task to an agent outside your computer, for example one that a partner offers on the web. It sends the message, looks up the state of the task and can cancel it. A2A, short for agent to agent, is the common protocol for this.',
            when: 'A supplier has an agent that knows its product, and Claude should start a task there for you.',
            after: 'The message text leaves your computer, and OMC does not check it for secrets by default. From an agent added by web address you get the state of the task, not its answer. Full answers come from other OMC installations, which you connect after turning on OMC_A2A_PEERS=1.',
            youNeed: 'The web address of an agent\'s card, which you add with omc a2a discover <address> --add <name>. Some agents also need a login or a key.',
        },
    },
    features: {
        'agent-reminder': {
            does: 'When Claude has searched more than ten times in one session without starting a helper agent, it sees one note: a wider search can go to an agent. The agent reads the many results, and only its answer comes back to your conversation.',
            when: 'You ask broad questions about a large project, and the conversation fills up with search results.',
            example: 'You ask where prices are rounded. After the eleventh search Claude sees the note and can give the rest to an agent.',
            after: 'The note is shown once per session and never stops a search. Claude may ignore it. Searches in files and on the web count, but not those made by agents. If Claude starts an agent, that adds to your usage.',
            with: [{ feature: 'read-budget', why: 'It limits large file reads, the other thing that fills a conversation.' }],
        },
        'subagent-stop-gate': {
            does: 'You no longer get "done" with nothing behind it. When a helper agent (subagent) of OMC stops with an empty report, or one that lacks the part its role must deliver, OMC tells it what is missing and lets it go on working.',
            when: 'You had a reviewer agent check a large change, and all that came back was one short sentence.',
            example: 'A code-reviewer agent ends with "Looks good." It is sent back to write its full review.',
            after: 'Each return costs another model turn. After three returns the agent may stop whatever it wrote. Only OMC\'s own agents are checked for their report; Claude Code\'s agents, such as Explore, and your own are not. A report that starts with SUCCESS or FAILED: needs no set parts. Needs OMC installed as a plugin.',
            with: [
                { feature: 'agent-yield', why: 'Agents that promised a structured result are also held until they send it.' },
                { feature: 'bg-jobs-gate', why: 'Agents are also held while a background job they started still runs.' },
                { feature: 'subagent-questions', why: 'An agent that stops to ask you something is let through.' },
            ],
        },
        'subagent-report-strict': {
            does: 'A verdict that a critic agent only quotes can no longer replace its real one. OMC takes the first line that starts with VERDICT:, where it otherwise takes the last VERDICT: anywhere in the report. The critic is the OMC agent that judges plans and changes.',
            when: 'A critic rejects a plan and further down quotes "VERDICT: APPROVE" from an older review.',
            example: 'The report starts with VERDICT: REJECT and later quotes VERDICT: APPROVE. OMC records REJECT; without this setting it records APPROVE.',
            after: 'Nothing new is blocked by this alone. It changes the verdict that OMC records for critics, and which reports skip the check for required parts: one that starts with SUCCESSFULLY is then checked like any other. Needs OMC installed as a plugin.',
            with: [
                { feature: 'subagent-stop-gate', why: 'It checks reports for required parts; this decides which ones may skip that.' },
                { feature: 'ultragoal-strict-gate', why: 'It relies on recorded verdicts, so a wrongly read one matters there.' },
            ],
        },
        'agent-result': {
            does: 'Claude can go back to what an agent wrote without running it again. OMC saves the final report of every helper agent in a file, and Claude gets the tool agent_result, which lists the saved reports and opens them piece by piece.',
            when: 'An hour ago an agent listed forty problems, the chat has been shortened since, and you want number 31.',
            example: 'Ask "What else did the security agent find?" Claude opens the saved report and starts no new agent.',
            after: 'You see a line with the file path each time an agent ends. Known secret formats are masked, and a report is cut at 200,000 characters. At the end of a session, reports older than 14 days are deleted. It needs OMC installed as a plugin, and the tool appears after you restart Claude Code.',
            with: [
                { feature: 'agent-yield', why: 'Structured results are saved in full too, not only the first 4 KB.' },
            ],
        },
        'agent-yield': {
            does: 'An agent can hand in its result as named fields, for example file, risk and reason, and OMC checks them against what was asked. Claude does not have to pick the facts out of a long text. The agent sends them with a tool called agent_yield.',
            when: 'Five agents each check one folder, and you want their findings in one table with the same columns.',
            example: 'Ask: "In the agent\'s task, add a code block marked omc-yield that holds a JSON Schema for file, risk and reason." Claude then receives those three fields.',
            after: 'Nothing changes until the task of an agent contains such a block, so ask Claude for it. Claude sees at most 4 KB of a result, and only from agents it waits for, not from background ones. After three results that do not fit, the next one is accepted as it is. Needs OMC as a plugin and a restart of Claude Code.',
            with: [
                { feature: 'subagent-stop-gate', why: 'Holds an agent that has not yet sent the result it was asked for.' },
                { feature: 'agent-result', why: 'Lets Claude read a result longer than 4 KB in full.' },
            ],
        },
        'subagent-questions': {
            does: 'An agent that is unsure can get an answer from you. Helper agents (subagents) cannot ask you themselves, so OMC tells them to put the question on the first line of their report. Claude is then reminded to ask you and to resume the agent.',
            when: 'An agent finds two ways to change the database and would otherwise pick one without telling you.',
            example: 'An agent ends with "NEED: Keep the old column? | yes | no". Claude asks you, and the agent goes on with your answer.',
            after: 'Expect more questions during long work. It is a reminder, so Claude can still ignore it. A question from an agent in the background reaches Claude only with its next tool call. A long question is cut, and its options may be left out. Needs OMC installed as a plugin.',
            with: [
                { feature: 'subagent-stop-gate', why: 'A report that is a question is not sent back as incomplete.' },
            ],
        },
        'bg-jobs-gate': {
            does: 'An agent does not report success while the tests it started are still running. OMC notes the background commands and agents that each agent starts. If one still runs when the agent stops, the agent is told to read its output or end it.',
            when: 'An agent starts a ten-minute build in the background and reports "build started" as its result.',
            after: 'It holds agents only together with Send agents back for a missing report, and at most three times. The main session works the other way: while Claude Code lists any background work, OMC modes such as ralph let Claude stop and wait. In a team, Claude is told which teammates wait for it. Needs OMC as a plugin.',
            with: [
                { feature: 'subagent-stop-gate', why: 'Required for holding agents; without it only the main session is affected.' },
            ],
        },
        'verdict-gate': {
            does: 'Reviews end with a clear decision. You list the agent types that must give one. If such an agent stops without a line like "VERDICT: APPROVE", or with two different verdicts, it is asked once to send its report again with exactly one.',
            when: 'Your own review agent writes a page of remarks, and you cannot tell whether the change may go in.',
            example: 'With OMC_VERDICT_GATE_AGENTS=critic,my-reviewer, a report without a verdict goes back once with a request for the line.',
            after: 'Nothing is checked until OMC_VERDICT_GATE_AGENTS names agent types, separated by commas. The second stop always passes, even without a verdict. Only fixed words count, among them APPROVE, REJECT, PASS, FAIL and REQUEST_CHANGES. It works for your own agents too. Needs OMC installed as a plugin.',
            with: [
                { feature: 'subagent-stop-gate', why: 'It checks OMC\'s own agents for the other parts of a report.' },
            ],
        },
        'coordinator-mcp-mutations': {
            does: 'One Claude session, or another program such as Codex, can run several Claude sessions in the background. It starts them in folders you allow, sends them messages, reads their answers and stops them. It can also answer their questions and permission requests.',
            when: 'You want to say once "update these three projects" and have a session work in each of them.',
            example: 'Ask: "Start a session in ~/work/shop and have it fix the failing test." Claude starts it and reports when it is done.',
            after: 'Every session uses your Claude usage. The steering Claude can approve requests that you would otherwise see. A request left open for about ten minutes goes to you as usual. Needs the coordinator set up as a tool server, your folders in OMC_COORDINATOR_MCP_ROOTS and Claude Code 2.1.257 or later.',
            with: [
                { feature: 'coordinator', why: 'Lets it also work with sessions that you opened yourself.' },
                { feature: 'hub', why: 'Shows the sessions in a browser; with a secret you can steer them there.' },
            ],
        },
        coordinator: {
            does: 'A session you opened yourself can join the ones Claude steers through the session coordinator, the OMC tool server for this. Claude adds it by its session id. From then on OMC records the last answer of each turn and the end of the session.',
            when: 'You already have a session at work in one project, and another session should wait for its result and carry on.',
            after: 'Nothing is recorded until a session is added. Its questions and permission requests stay with you; Claude can answer them only in sessions it started. The session must be in a folder listed in OMC_COORDINATOR_MCP_ROOTS. Secrets in saved answers are masked. Sessions Claude starts are recorded without this.',
            with: [
                { feature: 'coordinator-mcp-mutations', why: 'Required: the tool that adds a session is off without it.' },
            ],
        },
        hub: {
            does: 'One web page shows your Claude sessions and what each is doing. For coordinated ones you also see the last answer, and the questions and permission requests that wait. With a secret and OMC_COORDINATOR_MCP_MUTATIONS=1 you can also start, message, stop and answer them there.',
            when: 'Four sessions work in the background, and you want to see at a glance which one waits for you.',
            example: 'Run omc hub serve and open http://127.0.0.1:8788 in the browser.',
            after: 'Start the page with omc hub serve. Without a secret, local programs can read it, not change it. Changes need OMC_HUB_SECRET (24+ letters, digits, _ or -) and OMC_COORDINATOR_MCP_MUTATIONS=1; to start or message, also OMC_COORDINATOR_MCP_ROOTS. Set them in that shell. Another device needs the secret and --public-url.',
            with: [
                { feature: 'coordinator-mcp-mutations', why: 'Required if you want to start, message or stop sessions from the page.' },
            ],
        },
        acp: {
            does: 'Another coding agent does a task in your project, and you get its answer back. OMC talks to it over ACP (Agent Client Protocol), a common language for such agents. Codex, Gemini, OpenCode and Claude are ready to use; you can add others.',
            when: 'Claude is stuck on a bug, and you want to see what Codex makes of it without switching programs.',
            example: 'omc acp run codex --cwd . --task "Find out why the login test fails" prints the answer of Codex.',
            after: 'Your task goes to the other provider, which bills you. The agent may change files: OMC refuses the changes it asks about unless you set another rule, but cannot stop one that does not ask. Log in to that agent first. Codex, Gemini and Claude run through npx, which may download them. Events stay in .omc/state/acp.',
            with: [
                { feature: 'tools-acp', why: 'Lets Claude hand over tasks itself; without it you use omc acp in the terminal.' },
                { feature: 'security-disable-external-llm', why: 'Leaves only the agent named claude and refuses all others.' },
            ],
        },
        'tools-acp': {
            does: 'You can say "let Codex look at this" in the middle of a session. Claude sends the task to the other agent with the tool acp_run, waits and works on with the answer. It can also continue an earlier conversation with that agent.',
            when: 'You want a second opinion from another model on the change that Claude has just made.',
            example: 'Ask: "Have Gemini review src/login.ts and tell me what you agree with." Claude sends the task and compares.',
            after: 'Claude can start such a run on its own, and the other provider bills each one. A run is stopped after ten minutes unless Claude sets another limit. Claude sees the first 8,000 bytes of the answer; the rest is in a file. Refused in plan mode and for agents that may not edit files. Appears after you restart Claude Code.',
            with: [
                { feature: 'acp', why: 'Required: without it the tool does not exist.' },
            ],
        },
        a2a: {
            does: 'Your Claude can give work to agents that run elsewhere, for example at a partner company. You add an agent by the web address of its card, a small file that says what it can do. omc a2a lists the agents you added and can switch each one off.',
            when: 'A partner offers an agent for its product, and Claude should start tasks there while you work.',
            example: 'omc a2a discover https://example.com/.well-known/agent.json --add partner saves that agent as "partner".',
            after: 'Messages leave this computer, unchecked for secrets by default. Agents added by address send back only a task state, not an answer. Sending needs the A2A tools. A project can add agents in .omc/a2a-agents.json. To connect two OMC installations or answer others, also set OMC_A2A_PEERS=1.',
            with: [
                { feature: 'tools-a2a', why: 'Required for sending: it holds the tools that Claude uses.' },
            ],
        },
        'tools-a2a': {
            does: 'Claude can write to an outside agent, look up how the task is going and ask to cancel it. A connected OMC installation sends its answer back into your session. From an agent added by web address, Claude gets only a task number and a state.',
            when: 'A colleague also runs OMC, and you want their Claude\'s view on a change without leaving your session.',
            example: 'Ask: "Send peer beta a message: how do you handle logins?" Claude waits up to ten minutes and shows the reply of beta, a connected OMC.',
            after: 'The text of each message leaves this computer. Claude is told to treat a reply as untrusted, because another agent wrote it. For an agent added by web address, the answer itself does not come back into the session. The tools appear after you restart Claude Code.',
            with: [
                { feature: 'a2a', why: 'Required: it also holds the commands that add and accept agents.' },
            ],
        },
        board: {
            does: 'You write down tasks, set a budget in dollars, and Claude does them one after another without you. Each task gets its own session. If you gave the task a test command, OMC runs it afterwards and counts the task as done only when it passes.',
            when: 'You have six small fixes for tonight and want to read the finished changes in the morning.',
            example: 'omc board add "fix the parser" --verify "npm test", then omc board run --max-usd 5 works through the list.',
            after: 'Sessions change files in your project without asking, and the test command runs with your rights. Each session is billed, up to the budget of the run. Closing the terminal stops the run. A task that failed three times is blocked until you run omc board retry. A session over two hours is ended.',
            with: [],
        },
        delegate: {
            does: 'An agent with its own mail or calendar account cannot send more than you allow. At level 1 it reads and writes drafts, at level 2 it asks before each send, at level 3 it sends on its own. Tools you put on the blocked list are refused at every level.',
            when: 'Claude should sort an inbox and prepare replies, but a person must send them.',
            example: 'omc delegate init --level 1 --send "mcp__gmail__send*" writes the rules; Claude can then no longer send mail there.',
            after: 'It limits only the tools you list in .omc/delegate.jsonc. omc delegate init also prints permission rules; paste them into your settings yourself, because level 2 asks only through them. A mistake in the file blocks every tool until you fix it. You bring the account and its tool server. Needs OMC as a plugin.',
            with: [],
        },
        batch: {
            does: 'The same request runs over many files at once, for example a summary of each. You list the files in a plan, a provider works on them in the background, and OMC writes every answer to the file you named. It uses the batch service of Anthropic or a compatible provider.',
            when: 'Two hundred documents need a short summary each, and it is fine if the answers come tomorrow.',
            example: 'node ~/.claude/plugins/cache/omc/oh-my-claudecode/<version>/scripts/provider/provider-batch.cjs run plan.json --dry-run, run in your project folder, shows the highest cost and sends nothing.',
            after: 'The provider bills an API key, not your Claude subscription, and gets every listed file. In your shell, set OMC_BATCH=1 and the prices per million tokens (OMC_BATCH_INPUT_PRICE_PER_1M_USD, OMC_BATCH_OUTPUT_PRICE_PER_1M_USD). A plan over its cost limit is refused. Needs a provider profile. No file is overwritten.',
            with: [],
        },
        'team-report': {
            does: 'You get a table of what each person did on GitHub in the last day, week or month: commits, pull requests and issues, per person and per repository. If you name a Discord channel, its messages are counted too. No model is used for the numbers.',
            when: 'Every Monday you collect by hand what the team finished in the week before.',
            example: 'omc team-report generate --period week --repo my-org/shop prints the report. omc team-report schedule makes it a regular job.',
            after: 'It needs gh, the GitHub command line program, logged in. Commits count only once they are in the default branch, and bots are left out. Reports are kept on this computer in ~/.omc/team-reports; nothing is posted. The skill /oh-my-claudecode:team-report adds a short summary in words.',
            with: [
                { feature: 'discord', why: 'The report uses its bot token to count messages in a channel you name.' },
            ],
        },
        'herdr-bridge': {
            does: 'The sidebar of Herdr shows which of your Claude sessions is working, which is finished and which waits for a permission. Herdr is a program that runs several terminals side by side. OMC tells it the state each time something changes.',
            when: 'Six sessions run in Herdr, and you keep opening each one to see whether it needs you.',
            after: 'Outside Herdr it does nothing. Permission requests for commands, files and web pages show as blocked; other prompts need a hook you add by hand (see docs/HOOKS.md). The blocked mark can stay for a while after you have answered. Each report can delay Claude by up to about half a second. Needs OMC as a plugin.',
            with: [],
        },
        'mission-board-serve': {
            does: 'You can keep the progress of your agents open in a browser tab. For up to five pieces of work the page shows the goal, the state, the workers with their latest update and recent events, and it refreshes itself. It only shows; you cannot change anything there.',
            when: 'A team of agents works for an hour, and you want to follow it on a second screen.',
            example: 'omc mission-board --serve --port 8080 prints the address. Open it in the browser.',
            after: 'You start it yourself, and it runs until you stop the command. Any program on this computer can read the page unless you set --token. To open it from another device, give --host and a --token. Secrets are masked. Without this switch, omc mission-board still prints the same board once in the terminal.',
            with: [],
        },
    },
    options: {
        OMC_ACP_AGENT: 'For Zed, JetBrains and other editors with ACP: set omc-acp as the agent command there. Each prompt uses your Claude usage. Permission requests appear in the editor. omc serve gives programs read-only sessions and needs OMC_SERVE_TOKEN.',
        OMC_A2A_GUARD: 'For private content: turn it on at both ends; if already connected, swap cards and accept again. Each check is a paid Claude call. A failing message is not sent, or waits for your approval. Agents added by address get no messages.',
        OMC_A2A_PEERS: 'For two OMC users who accept each other. omc a2a serve answers with paid Claude runs that can read the folder you start it in. Without the guard, nothing checks what they send back. It listens locally; remote access is up to you.',
        OMC_A2A_REQUIRE_CARD_SIGNATURE: 'For those who add agents from the internet and know who signs their cards. It needs a file with the trusted keys, named in OMC_A2A_TRUSTED_SIGNERS; without it every such card is refused. Connected OMC installations are not affected.',
        OMC_AGENT_TYPE_DENY_MODE: 'For anyone who wants Claude to stop using certain agents, for example general-purpose. List them in OMC_AGENT_TYPE_DENY. shadow only logs every agent start; deny also refuses the listed ones. It works on its own. Plugin only.',
        OMC_BATCH_AUTOCOLLECT: 'On as long as batch tasks are on. Set it to 0 if no files should appear in the project by themselves; you then fetch the answers with the collect command of the batch script. It sends no new requests and never overwrites a file.',
    },
};
