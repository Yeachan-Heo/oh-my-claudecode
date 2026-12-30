export const guide = {
    bundles: {
        'other-providers': {
            does: 'Claude Code or its team workers run on the models of another company, or on a model server on your own computer. You describe the provider once in a provider profile: a block in the file providers.jsonc with its address, models and where the key is kept.',
            when: 'You have a plan with Z.ai or MiniMax and want routine work done there, while your own session stays on Claude.',
            after: 'Plain claude stays as it is; only what OMC\'s provider scripts start goes elsewhere. There your prompts, code and command output reach the provider, which may charge you; git push and git stash are refused, and workers cannot ask you questions. Models with another request format need the provider proxy.',
            youNeed: 'A provider profile, which the skill /oh-my-claudecode:provider-add writes with you, and an account with a key at that provider. A model server on your own computer needs no key.',
        },
        'account-pool': {
            does: 'Several Claude accounts work as one. A session starts on one account and moves to the next when that account reaches its limit, without a new login. A gateway, a small program on your computer, receives the session\'s requests and picks the account.',
            when: 'You have a private and a work subscription, and a long session stops in the afternoon because one of them has reached its limit.',
            after: 'Only sessions started with provider-accounts-launch.cjs use the pool. In them, commands that contain env, set or export are refused, even cat .env. They do not start if your settings file holds an API key or apiKeyHelper. When every account is at its limit, work stops, unless you add a second provider (off at first).',
            youNeed: 'At least two Claude accounts in a provider profile (a block in providers.jsonc) with accountPool.enabled set to true. You add accounts in a terminal with provider-accounts.cjs add.',
        },
        'omx-interop': {
            does: 'A program you write with the Claude Agent SDK, Anthropic\'s library for building agents, can hand tasks and messages to OMX and read its teams and their tasks. OMX (oh-my-codex) is a separate tool that runs teams of Codex agents.',
            when: 'Your own script runs Claude agents, and a Codex team in the same project should review what they wrote.',
            after: "Claude Code sessions with the OMC plugin do not get these tools. The panel's switch does not reach a program you start yourself, so also set OMC_INTEROP_TOOLS_ENABLED=1 where it starts. Tasks wait in .omc/state/interop in the project until OMX collects them; OMC does not start OMX.",
            youNeed: 'A program built on the Agent SDK that uses OMC\'s tool server, and OMX working in the same project.',
        },
    },
    features: {
        'provider-workers': {
            does: 'Claude Code runs on models from another company or from your own computer. The script provider-launch.cjs starts a session there; provider-team.cjs starts a team whose executor workers run there while other roles stay on Claude. A provider profile holds the address and models.',
            when: 'Your Claude plan is nearly used up, and a cheaper model could write the routine code while Claude plans and reviews.',
            example: 'OMC_PROVIDER_PROFILE=zai node ~/.claude/plugins/cache/omc/oh-my-claudecode/<version>/scripts/provider/provider-launch.cjs --settings session.json opens a session on zai. session.json may hold just {}.',
            after: 'Prompts, code and command output go to the provider, which may charge you. git push, git stash and some other commands are refused there, and workers cannot ask you questions. At most 4 sessions run at once unless the profile sets another limit. The skill /oh-my-claudecode:provider-add writes the profile.',
            with: [
                { feature: 'provider-proxy', why: 'Required for models with another request format; it also queues requests.' },
                { feature: 'provider-model-catalog', why: 'Finds out how much text the provider\'s models can hold.' },
            ],
        },
        'provider-model-catalog': {
            does: 'A long session on another provider is shortened before it outgrows the model. OMC looks up how much text each model holds in a built-in copy of the models.dev list and passes the number to Claude Code. Without this, OMC assumes 200,000 tokens unless your profile gives a number.',
            when: 'Your provider\'s model holds 128,000 tokens, and long sessions fail because Claude Code believes there is more room.',
            after: "The smallest window of the profile's models applies to the whole session. A model missing from the list counts as 200,000 tokens; a contextWindow in the profile wins. The panel switch also covers provider programs that you start in your own terminal.",
            with: [
                { feature: 'provider-workers', why: 'Only sessions and workers on a provider profile use this number.' },
            ],
        },
        'provider-proxy': {
            does: 'Requests to your provider pass through a small server on your own computer. It lets 4 run at once and queues the rest, tries again when the provider is busy, and keeps the key out of the sessions. It also translates for models that do not use the Anthropic format.',
            when: 'Several workers run at the same time, and the provider keeps answering that there are too many requests.',
            example: 'node ~/.claude/plugins/cache/omc/oh-my-claudecode/<version>/scripts/provider/provider-proxy.mjs start --profile zai starts it. The same command with stop in place of start ends it.',
            after: 'You start it yourself, and it runs until you stop it. Sessions started later use it without further setup. A "no quota left" answer is retried without end unless the profile lists its text in proxy.nonRetryableBodyPatterns. The start commands of the account pool and of GitHub Copilot also start this server.',
            with: [
                { feature: 'provider-translated-main', why: 'Lets your own session, not only workers, use a translated model.' },
                { feature: 'moa', why: 'Runs inside this server and combines the advice of several models.' },
            ],
        },
        'provider-advisor-input': {
            does: 'A worker on another provider can ask a Claude model for advice. With this on, the advisor also sees the code: the worker\'s changes, its new files and up to 6 files it names. Otherwise the advisor gets only the question and the task.',
            when: 'A worker asks why a test fails, and the advice stays general because the advisor never saw the code.',
            after: 'The code goes to Claude on your own login and counts against that plan. The worker must write its question in fixed fields with a DECISION line, or the call is refused. So is a request for .env files, keys or files outside the task folder. A file over 50,000 bytes is left out. Set it before the team starts.',
            with: [
                { feature: 'provider-rescue', why: 'The advice it demands after repeated failures then also looks at the code.' },
            ],
        },
        'provider-rescue': {
            does: 'A worker on another provider that fails the same test, build or lint run twice must ask a Claude model for advice before it may run a check again. Once the advice has arrived, checks are allowed again. OMC_PROVIDER_RESCUE=shadow refuses nothing and only keeps a log.',
            when: 'You left a worker alone, and an hour later it is still running the same failing test.',
            after: 'Each piece of advice is an Opus call that your own Claude account pays for, also in teams from provider-team.cjs, a script of Sessions and workers on a provider. A worker gets two per task; stuck again after that, it is refused every check and reports back. After three refusals without asking, the block ends.',
            with: [
                { feature: 'provider-advisor-input', why: 'Shows the advisor the code as well, not only the error line.' },
            ],
        },
        'provider-import': {
            does: 'A link or JSON file from a provider becomes a profile that OMC can use. The command first shows the address, format and models, then asks before it writes. It never takes a key from the link: you name a variable or a file that holds the key.',
            when: 'A provider\'s website offers a link that starts with ccr:// or omc://, and you do not want to edit the profile file by hand.',
            example: 'OMC_PROVIDER_IMPORT=1 node ~/.claude/plugins/cache/omc/oh-my-claudecode/<version>/scripts/provider/provider-import.cjs --file acme.json --key-env ACME_KEY shows the profile and asks before saving.',
            after: 'You can leave this off if you use the skill /oh-my-claudecode:provider-add; it turns the command on for itself. The panel switch does not reach your own terminal: put OMC_PROVIDER_IMPORT=1 before the command there. Addresses must use https, except for a server on your computer. Gemini formats are refused.',
            with: [
                { feature: 'provider-proxy', why: 'An imported model in an OpenAI format works only while this server runs.' },
            ],
        },
        kiro: {
            does: 'Workers and sessions can run on the models of Kiro, a coding assistant from AWS. You need a Kiro key, which starts with ksk_, and a provider profile, a block in the file providers.jsonc, with wireApi set to kiro for each Kiro model. While this is off, OMC refuses such a profile.',
            when: 'You pay for Kiro, have credits left this month and want workers to use them.',
            after: 'Your conversation and code go to Kiro, and OMC\'s requests claim to come from Kiro\'s own command-line program; read Kiro\'s terms first. Start Local proxy for provider requests yourself and restart it after a change. The Docs page below lists the profile fields. The switch also covers provider commands in your terminal.',
            with: [
                { feature: 'provider-proxy', why: 'Required: it translates between Claude Code and Kiro.' },
                { feature: 'provider-translated-main', why: 'Required if your own session, not only workers, should run on Kiro.' },
            ],
        },
        'copilot-gateway': {
            does: 'Workers run on the models of your GitHub Copilot subscription. You sign in once in the browser, and OMC writes a provider profile named copilot. The start command then runs two small programs on your computer that pass the requests to Copilot.',
            when: 'Your employer pays for GitHub Copilot, and you want workers to use it instead of your Claude plan.',
            example: 'OMC_COPILOT_GATEWAY=1 node ~/.claude/plugins/cache/omc/oh-my-claudecode/<version>/scripts/provider/provider-copilot.mjs login signs you in. With start in place of login it gets Copilot ready.',
            after: 'Every answered request counts as one premium request, and one task makes many. Your code goes to GitHub. You need Python 3.11 or newer with the package microsoft-copilot-sdk 2.0.6. The panel switch does not reach your own terminal: put OMC_COPILOT_GATEWAY=1 before each command there.',
            with: [
                { feature: 'provider-translated-main', why: 'Required if your own session, not only workers, should run on Copilot.' },
                { feature: 'provider-workers', why: 'Starts the workers. With other profiles present, set OMC_PROVIDER_PROFILE=copilot.' },
            ],
        },
        'provider-translated-main': {
            does: 'The session you type in can run on a model from Ollama, GitHub Copilot or Kiro. Such models use another request format than Claude, so the provider proxy translates each message. While this is off, OMC allows them only for workers and refuses to start your session.',
            when: 'A model runs in Ollama on your computer, and you want to talk to it in Claude Code, not only send it jobs.',
            after: 'OMC does not check that the model can use tools: it may chat well and still fail to read or edit files. The script probe-main-session-tools.cjs tests this. The provider proxy must be running. You start the session with provider-launch.cjs.',
            with: [
                { feature: 'provider-proxy', why: 'Required: without this server the session does not start.' },
            ],
        },
        'vision-bridge': {
            does: 'A model that cannot see pictures gets a written description instead. When it opens an image or a PDF with the Read tool, OMC sends the file to a second model that can see and passes on what that model wrote.',
            when: 'You work on a text-only model and ask it to look at a screenshot of a broken page.',
            after: 'Each file goes to the second model, which may charge. The profile must set vision: false on its default model and name a vision model in extraModels; Claude sessions are left alone. Nothing is replaced if the call fails, a file is over 20 MB or OMC_SECURITY=strict is set. PDFs need pdf-lib, at most 20 pages.',
            with: [
                { feature: 'provider-workers', why: 'Starts the provider session in which images are described.' },
            ],
        },
        'tools-offload': {
            does: 'Claude gets the tool offload_task, which gives files and a question to a cheaper model and returns only its answer. A long file then does not fill the conversation. Two jobs are built in: summary answers a question, log-digest shortens a log. Your provider profile can add more.',
            when: 'A build log has thousands of lines, and Claude only needs to know which step failed.',
            after: 'The text goes to the provider in your profile, which bills each call; without a profile every call fails. Secrets are masked where OMC recognises them. Nobody checks the answer against the files. Jobs of the kind generate, which you define yourself, write a file. Restart Claude Code to get the tool.',
            with: [],
        },
        moa: {
            does: 'Several models work on one question. Each gives advice, and a last model, which can also use tools, writes the answer you see. You choose the models in the moa section of a provider profile. A set named duo can then be picked as the model claude-moa-duo.',
            when: 'You are choosing a database design and want the views of three models in one answer.',
            example: 'Add a set named duo to the profile, turn this on, start the provider proxy and use the model claude-moa-duo in a provider session. omc moa list shows your sets.',
            after: 'Every model in the set receives your conversation, and its provider bills it. By default the advice is asked for once per message you send. The answer waits for the slowest model, at most 5 minutes. The provider proxy reads this switch only when it starts, so stop it and start it again after a change.',
            with: [
                { feature: 'provider-proxy', why: 'Required: this server asks the models and combines their advice.' },
            ],
        },
        'account-pool': {
            does: 'When one Claude account reaches its limit, the running session goes on with the next account in your list. A gateway on your computer holds the keys and sends each request with the right one. A session keeps its account until that account is blocked.',
            when: 'You pay for two Claude subscriptions and log out and in again each time one of them runs out.',
            example: 'OMC_PROVIDER_PROFILE=mine node ~/.claude/plugins/cache/omc/oh-my-claudecode/<version>/scripts/provider/provider-accounts-launch.cjs opens a session. /oh-my-claudecode:accounts status lists accounts.',
            after: 'Plain claude is unaffected. In a pool session, commands holding env, set or export are refused, even set -e or cat .env. Needs accountPool.enabled: true, accounts and an Anthropic address. An API key or apiKeyHelper in settings stops the start. Add accounts in a terminal. The gateway runs until stopped.',
            with: [
                { feature: 'provider-outage-fallback', why: 'Uses a second provider when all accounts are at their limit.' },
            ],
        },
        'provider-agent-roles': {
            does: 'Helper agents that Claude starts can use another account than your session. You give an account a list of roles, for example executor, and requests from agents of that type go to it. All other agents stay on the account of the session.',
            when: 'Executor agents use up the account you work on yourself, and you want them on a second one.',
            after: 'It works in sessions started with provider-launch.cjs while the provider proxy runs. Sessions from provider-accounts-launch.cjs record no roles, so nothing changes there. There is no switch: set accountPool.enabled to true and add roles to an account in the profile. A session pinned to one account ignores the roles.',
            with: [
                { feature: 'provider-workers', why: 'Starts the sessions in which roles are recorded.' },
                { feature: 'provider-proxy', why: 'Required: this server chooses the account for each request.' },
            ],
        },
        'provider-outage-fallback': {
            does: 'Work goes on when your provider cannot answer. If every account in the pool is at its limit, requests go to a second provider profile that you name. With accountPool.fallbackOnOutage set to true, they also go there while the provider is down.',
            when: 'The provider fails in the middle of a long run, and you would rather continue on another model than wait.',
            after: 'The second provider then gets your conversation and may charge you. A conversation with thinking blocks, saved model reasoning, is not moved. It works only while the provider proxy runs. Name the profile in accountPool.fallbackProfile; both need accountPool.enabled: true. An outage means 3 failed requests in a row.',
            with: [
                { feature: 'account-pool', why: 'Starts Claude sessions on the pool whose limit triggers the change.' },
            ],
        },
        'interop-tools-enabled': {
            does: 'A program on Anthropic\'s Claude Agent SDK that uses OMC\'s tool server gets eight tools for working with OMX, a separate tool (oh-my-codex) that runs Codex agents. They send tasks and messages, read the replies, and list OMX\'s teams and tasks.',
            when: 'You write your own agent program with OMC\'s tools and want to pass a review to Codex agents in the same project.',
            after: 'It changes nothing in a Claude Code session with the OMC plugin. Set OMC_INTEROP_TOOLS_ENABLED=1 where your program starts; the panel switch reaches it only if Claude Code runs it. Tasks and messages are files in .omc/state/interop; OMX has to read them there.',
            with: [
                { feature: 'interop-direct', why: 'Adds messages that go straight to a worker of an OMX team.' },
            ],
        },
        'interop-direct': {
            does: 'A program built on the Claude Agent SDK can put a message straight into the mailbox of one worker in an OMX team, or of every worker. OMX (oh-my-codex) is a separate tool that runs Codex agents. Without this, messages wait in a shared folder.',
            when: 'A Codex worker is going in the wrong direction, and your program should tell that one worker now.',
            after: 'Your program then changes files that belong to OMX. The panel cannot switch this on: before your program starts, set OMC_INTEROP_TOOLS_ENABLED=1, which adds the tool, plus OMX_OMC_INTEROP_ENABLED=1 and OMX_OMC_INTEROP_MODE=active. Without the last two the tool refuses to write.',
            with: [
                { feature: 'interop-tools-enabled', why: 'Required: it adds the tool that sends the message.' },
            ],
        },
    },
    options: {
        OMC_PROVIDER_DENIAL_NOTICE: 'For single jobs run with provider-task.cjs: the result names tools the worker may have been refused. A timed-out command can be listed by mistake.',
        OMC_PROVIDER_CATALOG_AUTO_UPDATE: 'For a provider list your team shares. Set its address in OMC_PROVIDER_CATALOG_URL; only https works. Profiles use it with extends: "catalog:<id>". Fetched when provider-launch.cjs starts a session, at most daily.',
        OMC_PROVIDER_MODEL_CATALOG_REFRESH: 'For provider models newer than the list built into OMC. The current list is fetched from models.dev when provider-launch.cjs starts a session, at most daily. It works only while Size limits of provider models is on.',
        OMC_PROVIDER_ADVISOR_JOURNAL: 'Turn it on to see later what the advisor said and what it cost. The advice is kept for 30 days with known secrets masked. A worker must then give a reason with --event, for example --event plan, or its call is refused.',
        OMC_OFFLOAD_PROFILE: 'Set it if you have several provider profiles and these jobs should use a certain one, for example the cheapest. Without it, they use OMC_PROVIDER_PROFILE, else defaultProfile, else your only profile.',
    },
};
