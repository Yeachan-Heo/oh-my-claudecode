export const guide = {
    bundles: {
        'home-assistant': {
            does: 'Ask Claude what is on at home, or to change it, and it talks to Home Assistant, the program that runs your smart home. Claude sees the devices and their states and can run their actions, for example turn off a light or set the heating.',
            when: 'You sit at the computer and want the heating lower without opening another app.',
            after: 'Claude acts on real devices, locks and alarms included if you have them. Actions that start scripts, automations or commands are refused. Claude reads a state only when it looks for it: changes at home do not arrive on their own. The tools appear after you restart Claude Code.',
            youNeed: 'A Home Assistant this computer can reach and, in HASS_TOKEN, an access token from your Home Assistant profile. Also HASS_URL, unless the address is http://homeassistant.local:8123.',
        },
        'session-summary': {
            does: 'When a session ends, OMC writes down its id, how long it took, why it ended, how many helper agents ran and which OMC modes were active. The summary goes to a file or to Telegram, Discord or Slack. It holds nothing from the conversation.',
            when: 'You run many sessions a day and want a plain log of them, with no messages while Claude works or waits.',
            after: 'This is an older setting that the next major version removes; for chat apps, Session notifications replace it. If those already report the end of a session in the same app, no summary is sent there. At present the duration usually reads "unknown" and the modes "none", even after ralph.',
            youNeed: 'One target: a file path, a Telegram bot token with a chat id, or a webhook link from Discord or Slack. The command omc config-stop-callback saves it.',
        },
    },
    features: {
        homeassistant: {
            does: 'Claude can check whether a window is open or dim the lights, through Home Assistant, the program that runs your smart home. It gets four tools: list the devices, read one of them, list the possible actions and run an action.',
            when: 'You write an automation for your home and want Claude to look up the real device names and try one out.',
            example: 'Ask "Is any light still on upstairs?" Claude lists the lights with their states and can turn them off.',
            after: 'Claude can run any action, on locks and alarms too, except those that start scripts, automations or commands or manage Home Assistant itself. It needs an access token in HASS_TOKEN, and HASS_URL if the address is not http://homeassistant.local:8123. The tools appear after you restart Claude Code.',
            with: [
                { feature: 'channel-homeassistant', why: 'The other direction: changes at home reach Claude during a session.' },
                { feature: 'channel', why: 'With its message tool on, Claude can also leave a notice in Home Assistant.' },
            ],
        },
        'tools-homeassistant': {
            does: 'Adds homeassistant to OMC_ENABLE_TOOLS, the list of extra tool groups that Claude gets. The group holds the four tools that list your smart home devices, read their states, list the possible actions and run them.',
            when: 'You keep all extra tools in one list, such as OMC_ENABLE_TOOLS=jq,homeassistant, and want no separate variable for this one.',
            after: 'Turning off this entry leaves the tools on while OMC_HOMEASSISTANT=1 is set. The access token goes in HASS_TOKEN, and HASS_URL is needed if Home Assistant is not at http://homeassistant.local:8123. Claude acts on real devices. A change of the list works after you restart Claude Code.',
            with: [
                { feature: 'homeassistant', why: 'The main switch for the same tools. One of the two is enough.' },
            ],
        },
        'stop-callback-file': {
            does: 'After each session you find a small file with the session id, start and end time, reason, number of helper agents and OMC modes. Start time and duration usually read unknown, and the modes none. The file is Markdown, or JSON if a script should read it.',
            when: 'At the end of the week you want to see in one folder which sessions ran and when.',
            example: 'omc config-stop-callback file --enable --path ~/claude-log/{date}-{time}.md saves a new file for every session.',
            after: 'Put {session_id}, or {date} and {time}, in the path; otherwise each session overwrites the last file. Both times are in UTC. OMC already keeps the same facts as JSON in .omc/sessions of the project, so this is for another place or format. The next major version removes this older setting.',
            with: [],
        },
        'stop-callback-telegram': {
            does: 'Your own Telegram bot writes to you when a session ends, with the session id, the reason and the number of helper agents. Its lines for duration and OMC modes usually read unknown and none. With --tag-list name1,name2 in the setup command it also mentions those people.',
            when: 'Long runs finish at night, and in the morning you want one message per session and nothing else.',
            example: 'omc config-stop-callback telegram --enable --token <token> --chat <id> saves the bot and turns the summary on.',
            after: 'This older setting is removed in the next major version. It needs both a bot token and a chat id. No summary is sent if Telegram notifications already report session ends. With OMC_TELEGRAM=1 and no other notification settings, start and idle messages reach the chat too. A failed send is not repeated.',
            with: [
                { feature: 'telegram', why: 'The newer way: it can also report the start and that Claude waits for you.' },
            ],
        },
        'stop-callback-discord': {
            does: 'A Discord channel gets a message for every session that ends: its id, reason and number of helper agents. Duration and OMC modes usually read unknown and none. OMC posts through a webhook, a link that you create in the server settings.',
            when: 'Your team keeps a Discord channel as a log and wants to see there which Claude sessions have ended.',
            example: 'omc config-stop-callback discord --enable --webhook <link> saves the link and turns the summary on.',
            after: 'Only an https discord.com or discordapp.com link works; any other sends nothing, without an error. No summary comes if Discord notifications already report session ends. With OMC_DISCORD=1 and no other notification settings, start and idle messages go there too. The next major version removes this setting.',
            with: [
                { feature: 'discord', why: 'The newer way: it can also report the start and that Claude waits for you.' },
            ],
        },
        'stop-callback-slack': {
            does: 'For every session that ends, a Slack channel shows its id, reason and number of helper agents. Duration and OMC modes usually read unknown and none. OMC posts through an incoming webhook, a link that you create in Slack for one channel.',
            when: 'Your team follows its work in Slack, and ended Claude sessions should show up between the other messages.',
            example: 'omc config-stop-callback slack --enable --webhook <link> saves the link and turns the summary on.',
            after: 'The link must start with https://hooks.slack.com; with any other link nothing is sent and you get no error. If Slack notifications already report session ends, the summary is left out. A failed send is not repeated. This older setting goes away in the next major version.',
            with: [
                { feature: 'slack', why: 'The newer way: it can also report the start and that Claude waits for you.' },
            ],
        },
        openclaw: {
            does: 'Your OpenClaw agent learns what happens in a Claude session and can react to it. OpenClaw is a separate agent program. For each event you choose, such as a prompt, a tool call, a question or a stop, OMC sends it a message or runs a command of yours.',
            when: 'OpenClaw already writes to you on your phone, and it should pass on the questions that Claude asks.',
            example: 'Link ask-user-question to your gateway in the config file. When Claude asks something, OpenClaw gets the question and the project name.',
            after: 'Nothing is sent until ~/.claude/omc_config.openclaw.json has "enabled": true, a gateway (an address or a command) and the events. Prompts, commands, questions and, in tmux, terminal lines go out unmasked. The address must use https unless it is local. A stop with no project change may be left out.',
            with: [
                { feature: 'private-tags', why: 'Leaves text between <private> tags out of the prompts that are sent.' },
            ],
        },
        'presence-hint': {
            does: 'Claude knows whether you sit at the computer. OMC checks how long you have not used it; after two minutes you count as away. The note comes at the start of a session, and with a later message of yours if the state has changed.',
            when: 'You often write to Claude from your phone, and it should not ask you to look at something on the screen.',
            after: 'The note only informs; what Claude should do when you are away you write in CLAUDE.md. In tmux, only activity in that terminal counts. On Linux without tmux it needs an X11 desktop and the xprintidle program. If nothing can be measured, the note says unknown. It needs OMC installed as a plugin.',
            with: [
                { feature: 'presence-gate', why: 'Skips the chat message that Claude has finished while you are at the computer.' },
            ],
        },
        deck: {
            does: 'Sessions that wait for a permission, an answer or your next message can be shown on a Stream Deck, a small keypad with programmable keys. OMC records what each session waits for. omc deck status lists it, and omc deck reply sends one key to the session.',
            when: 'Several sessions run side by side, and you want to approve a step without looking for the right window.',
            example: 'omc deck status --json shows a session that waits for permission. omc deck reply <session> --id <id> --key 1 picks the first answer.',
            after: 'OMC ships no Stream Deck plugin: you set up the keys and what they show yourself. Sessions must run in cmux, a terminal program, with OMC as a plugin. Only 1 to 4, enter, esc and shift+tab can be sent, and only while the screen still shows the request. Per the OMC docs, replies are not yet tested in a live cmux.',
            with: [],
        },
        observer: {
            does: 'Decisions, promises and plans from a group chat become notes in the project\'s wiki, the pages OMC keeps for Claude. omc observe --source slack --slack-source team starts it for the source team. While it runs, it collects messages, and a Claude model turns them into notes.',
            when: 'Your team settles things in Slack, and Claude should know what was decided when it works on the project.',
            example: 'omc observe slack add --name team --channel <id> --dry-run prints a notice for the members. Post it in the channel, then save the source with --members-notified in place of --dry-run.',
            after: 'Chat text goes to Claude; only key-like strings and PASSWORD=value are masked. A new Slack source reads the last 30 days. One Claude call covers up to 50 messages or an hour. One-to-one chats are skipped by default. iMessage needs an account at Photon, an outside service. Set OMC_OBSERVER_SLACK_TOKEN in your terminal.',
            with: [],
        },
    },
    options: {
        OMC_HA_WATCH_ALL: 'For a small home, or to see what arrives. Every message uses tokens, and a busy home sends many. It works only in a session started with the homeassistant source. OMC_HA_IGNORE_ENTITIES lists the devices to leave out.',
        OMC_OPENCLAW_DEBUG: 'Turn it on when OpenClaw does not react. Attempts go to openclaw-wake.log in .omc/state, with ok or the error; the session end is not logged. No line for another event usually means the config file does not list it.',
    },
};
