export const guide = {
    bundles: {
        'second-opinion': {
            does: 'You do not have to rely on a single answer. Pick one or more ways: a second Claude that reviews the work while it goes on, a council where several models criticize each other, or questions to GitHub Copilot.',
            when: 'Claude is sure of its solution, and you want to hear another view before you build on it.',
            after: 'Project content goes to every service you use, and each call is billed or counted by that service. The second Claude works without being asked, about every 20 minutes. The council answers when called; Claude may also ask Copilot itself. Codex or Gemini alone can be asked with /oh-my-claudecode:ask, without this bundle.',
            youNeed: 'The programs of the way you pick, signed in: claude for the reviews, two of codex, gemini and claude for the council, copilot for Copilot. The reviews also need the OMC plugin.',
        },
        'agent-model-choice': {
            does: 'Strong models do the hard work and cheaper ones the rest, as you decide. You choose a Claude model for each helper agent, such as the planner, and one default model for each outside program used in teams, such as Codex or Gemini.',
            when: 'The planning and review agents run on opus, and your limit is used up by noon.',
            after: 'You write the names yourself, for example {"agents": {"planner": {"model": "sonnet"}}} in .claude/omc.jsonc, or in ~/.config/claude-omc/config.jsonc for all projects. Stronger models cost more. Off at first: Check the Codex model name, and One model for agents in your editor, for editors that run Claude through OMC.',
            youNeed: 'For helper agents, OMC as a Claude Code plugin. For outside workers, their program, for example codex, signed in; Default models of outside workers shows an example of their entry.',
        },
    },
    features: {
        advisor: {
            does: 'Mistakes can come to light while Claude is still working. A second Claude reads the new part of the session about every 20 minutes. If something looks wrong, Claude gets a note after its next step. A serious problem also keeps Claude from finishing once.',
            when: 'Claude works alone for two hours, and a wrong turn at the start would spoil all of it.',
            example: 'With OMC_ADVISOR_MODEL=opus, Opus does the reviews. Without it, the standard model of your claude program does.',
            after: 'Each review is a paid Claude call of up to $0.25 by default, with no limit per session until you set one. The session text goes to Claude again, with recognized secrets masked. Shorter sessions than 20 minutes get no review. It needs the claude program, signed in, and the OMC plugin.',
            with: [],
        },
        council: {
            does: 'You get one recommendation that several AI models have argued over. Each answers alone, criticizes the other answers and corrects its own; then one of them writes the summary. OMC checks that code they quote really exists in the material they received.',
            when: 'You have to choose between two database designs, and the opinion of one model is not enough.',
            example: '/oh-my-claudecode:council Is this plan safe to build? --context-file docs/plan.md returns a recommendation and the points where the models disagree.',
            after: 'Your question, attached files and uncommitted git changes go to every model, and each can read project files. Only the changes are masked, not always fully. Three models make about 10 calls, billed or counted by each provider. You need two of codex, gemini and claude, signed in. They do not see your conversation.',
            with: [
                { feature: 'security-disable-external-llm', why: 'Leave it off: with it, a council with Codex or Gemini does not start.' },
            ],
        },
        'copilot-cli': {
            does: 'You can hear what GitHub Copilot thinks about a problem and keep its answer. OMC passes your question to copilot, the terminal program of GitHub Copilot, and saves the reply as a file in the project. Claude can do this for you too.',
            when: 'Your company pays for Copilot, and you want its view on a bug that Claude cannot find.',
            example: 'omc ask copilot "Why does the login test fail only on Windows?" prints the name of the file with the answer, in .omc/artifacts/ask.',
            after: 'Your question and the project content Copilot reads go to GitHub, and each question counts as one premium request. OMC cannot limit Copilot to reading, as it can with Codex or Gemini. You need the copilot program and a login with copilot login. Nothing is sent until you or Claude ask.',
            with: [
                { feature: 'security-disable-external-llm', why: 'Leave it off: it refuses every question to Copilot.' },
            ],
        },
        'agent-models': {
            does: 'Each helper agent of OMC runs on the Claude model you pick for it: haiku, sonnet, opus or fable. Agents come with a model already chosen, and your entry replaces it. Several choices can be saved together as a profile and switched by name.',
            when: 'Your project is hard, and the agent that writes the code should use opus, not sonnet.',
            example: 'With {"agents": {"executor": {"model": "opus"}}} in .claude/omc.jsonc, the agent that writes code uses opus in this project.',
            after: 'Stronger models cost more or use up your limit sooner. You write the names in .claude/omc.jsonc or, for all projects, in ~/.config/claude-omc/config.jsonc. A model that Claude names for an agent wins. The main conversation keeps its own model. Without the OMC plugin, only editors using OMC through ACP read these names.',
            with: [
                { feature: 'routing-force-inherit', why: 'Changes only agents without a model set here, in editors that use OMC through ACP.' },
            ],
        },
        'external-models': {
            does: 'Team workers from other companies start with the model you chose, so you do not name it each time. In an OMC team, a worker can be another AI program: Codex, Gemini, Antigravity, Grok, Cursor or opencode. You choose one default model for each program.',
            when: 'Your Codex workers should use a smaller model, because the large one eats up your plan.',
            example: 'With {"externalModels": {"defaults": {"codexModel": "gpt-5.5"}}} in .claude/omc.jsonc, omc team 2:codex "review the login" uses gpt-5.5.',
            after: 'Setting a name starts nothing. When you do use such a worker, project content goes to that company, which bills or counts the work. A model set for a role in team.roleRouting wins, and a running team keeps its models. You need the program of each worker, signed in. omc ask ignores these names.',
            with: [
                { feature: 'codex-discovery', why: 'Warns you when the Codex model named here is not in the list from Codex.' },
            ],
        },
        'codex-discovery': {
            does: 'You find out about a wrong Codex model name before a worker fails. When you run omc doctor providers or omc config --validate, OMC starts the Codex program, reads its model list and looks for the model you set.',
            when: 'You typed the model name by hand, and Codex workers stop right after they start.',
            example: 'omc models discover codex prints the list whenever you want, even with this switch off.',
            after: 'Nothing is checked until you run one of those two commands. You get a warning, and the setting stays as it is. No model is called, so it costs nothing. A name on the list does not prove that your plan includes the model. You need the codex program, signed in.',
            with: [
                { feature: 'external-models', why: 'The Codex model you set there is the one that gets checked.' },
            ],
        },
        'routing-force-inherit': {
            does: 'In a code editor that runs OMC through omc acp agent, agents use the model of the main session. ACP is the protocol such editors use. OMC already does this by itself when it detects Bedrock, Vertex AI, another server address or a model that is not Claude.',
            when: 'You work with OMC in your editor and want every agent on your session\'s model, not on its own.',
            after: 'An agent for which you set a model of its own keeps it. The session\'s model must be set in a variable such as ANTHROPIC_MODEL, otherwise agents keep their models. In normal Claude Code sessions they keep them too; only the replacements in routing.modelAliases stop working.',
            with: [
                { feature: 'agent-models', why: 'An agent with a model set there keeps it, also in your editor.' },
                { feature: 'acp', why: 'Needed: its option Use Claude with OMC from your editor starts these sessions.' },
            ],
        },
        'model-overlay': {
            does: 'Claude and its helper agents start with a few more working rules, for example to track longer work in a list and to read the results of background tasks before the final answer. They are given to opus, sonnet and haiku, and you can replace them with your own.',
            when: 'You already work with these rules and want to keep them until they are removed.',
            example: 'Your own file ~/.omc/model-overlays/claude-main.md replaces the rules for the main conversation.',
            after: 'Better not to start with it: the next major version removes it, and there is no successor. The rules take up to 1000 characters of the conversation at each session start and for each agent. After a change of model, they are updated only at the next session start. Works only with the OMC plugin.',
            with: [],
        },
        infer: {
            does: 'A script or a terminal can use AI without an open Claude session. One command asks Claude, Codex or Gemini a question, makes an image, video, music or a speech file, or turns text into numbers for a search by meaning (embeddings).',
            when: 'Your release script should summarize the list of changes each time it runs.',
            example: 'omc infer model run --provider codex --prompt "Explain this error in one sentence" prints the answer. Add --json for a script.',
            after: 'Your text and files go to the service you choose, which bills or counts the call. Questions need that program, signed in, and do not work on Windows. Images, speech, video, music and embeddings each need their own settings; omc infer list shows which are ready.',
            with: [
                { feature: 'security-disable-external-llm', why: 'Leave it off: it allows only Claude questions and local embeddings.' },
            ],
        },
        'company-context': {
            does: 'Claude can look up the rules and terms of your company before it plans or builds. The skills deep-interview, ralplan, autopilot and ralph describe the task to a tool that your company runs. Its answer serves as reference, not as an order.',
            when: 'Claude keeps suggesting a library that your company does not allow.',
            example: '{"companyContext": {"tool": "mcp__acme__get_company_context"}} in .claude/omc.jsonc names the tool to ask.',
            after: 'A summary of the task, which can name files, goes to that tool; ralph sends one before every step. The tool must be connected to Claude Code as an MCP server, the usual way to add tools. Claude can miss the call. If the tool fails, work goes on with a note; "onError": "fail" makes it stop.',
            with: [],
        },
    },
    options: {
        OMC_ADVISOR_STOP: 'For runs that must end on time. A serious problem then appears as a message at the end of the turn, and Claude does not have to deal with it first. Notes during the work stay the same. It has an effect only with Review by a second Claude.',
        OMC_ADVISOR_SESSION_MAX_USD: 'For long sessions with Review by a second Claude, which has no limit per session. Set the amount as an environment variable. A review starts only if its own limit, $0.25 by default, still fits, so an amount below that allows none.',
        OMC_COUNCIL_PROVIDER_PROBE: 'For people who pick the council\'s models with --providers. Without it, the council starts although a program is missing, and that model drops out. Models from OMC_COUNCIL_ROSTER are not checked. It does not test whether you are signed in.',
        OMC_COUNCIL_QUOTE_VERIFY: 'Leave it on. A model that quotes code which does not exist is marked, and its answer does not count. Turn it off only if good answers are lost because they quote files you did not attach. Ordinary sentences are never checked.',
        OMC_COUNCIL_REQUIRE_CONTEXT: 'For people who forget --context-file. The council is refused before any paid call, not just warned. Only paths starting with /, ./, ../ or ~/ are noticed, so docs/plan.md passes. Any attached file is enough, even a different one.',
        OMC_COUNCIL_REQUIRE_GROUNDED_APPROVE: 'For code reviews, where a bare "looks good" is worth little. With no code to quote, approving answers are dropped, so the paid round can fail. Quotes from documents such as .md files do not count. It needs Check quoted code to stay on.',
    },
};
