export const bundles = [
    {
        id: 'chat-notifications',
        title: 'Chat notifications',
        summary: 'Get a chat message when a Claude session starts, ends or waits for you. You pick the app and connect it.',
        group: 'messages',
        starter: 8,
        core: [
            {
                feature: 'notify',
                onBecause: 'Sending is its purpose. In tmux, idle and end notices also carry recent terminal lines.',
            },
        ],
        choices: [
            {
                id: 'chat-platform',
                title: 'Where the messages go',
                pick: 'any',
                of: [
                    {
                        feature: 'telegram',
                    },
                    {
                        feature: 'discord',
                    },
                    {
                        feature: 'slack',
                    },
                    {
                        feature: 'webhook',
                    },
                    {
                        feature: 'feishu',
                    },
                    {
                        feature: 'relay',
                    },
                    {
                        feature: 'ntfy',
                    },
                    {
                        feature: 'irc',
                    },
                    {
                        feature: 'mattermost',
                    },
                    {
                        feature: 'matrix',
                    },
                    {
                        feature: 'signal',
                    },
                    {
                        feature: 'simplex',
                    },
                    {
                        feature: 'sms',
                        startsOff: 'Twilio bills every message it sends.',
                    },
                    {
                        feature: 'line',
                    },
                    {
                        feature: 'google-chat',
                    },
                    {
                        feature: 'buzz',
                    },
                    {
                        feature: 'dingtalk',
                        startsOff: 'It sends nothing until Reply to notifications (reply-enabled) is on and you have written to the robot.',
                    },
                    {
                        feature: 'wecom',
                    },
                    {
                        feature: 'weixin',
                    },
                    {
                        feature: 'nextcloud-talk',
                    },
                    {
                        feature: 'synology-chat',
                    },
                    {
                        feature: 'zalo-bot',
                    },
                    {
                        feature: 'teams',
                        startsOff: 'It sends nothing until Reply to notifications (reply-enabled) is on and the bot got a message there.',
                    },
                    {
                        feature: 'clickclack',
                    },
                    {
                        feature: 'twitch',
                    },
                    {
                        feature: 'nostr',
                    },
                    {
                        feature: 'qqbot',
                    },
                    {
                        feature: 'whatsapp',
                        startsOff: 'Unofficial: WhatsApp may restrict your account. Needs your consent and Reply to notifications (reply-enabled).',
                    },
                    {
                        feature: 'whatsapp-cloud',
                    },
                    {
                        feature: 'zalo-personal',
                        startsOff: 'Unofficial: Zalo may restrict your account. Pairing needs Reply to notifications (reply-enabled).',
                    },
                    {
                        feature: 'tlon',
                    },
                ],
            },
        ],
        addons: [
            {
                feature: 'notify-compaction',
                without: 'No message when Claude Code shortens a long conversation.',
                onBecause: 'It adds one short message each time a conversation is shortened, in the chat you already picked.',
            },
            {
                feature: 'event-ledger',
                without: 'There is no list of sent notices, and a repeated session-end notice can reach you twice.',
            },
            {
                feature: 'notify-send',
                without: 'Claude and your scripts cannot write to your chat with omc notify send.',
                startsOff: 'Claude could send the text of any file it can read to your chat.',
            },
            {
                feature: 'notify-last-reply',
                without: 'The idle notice does not include Claude\'s last answer.',
                startsOff: 'It sends the text of Claude\'s last answer to your chat.',
            },
            {
                feature: 'notify-outbox',
                without: 'A webhook delivery that fails is lost instead of sent again later.',
                startsOff: 'It helps only with Webhook notifications (webhook) or Relay connector (relay).',
            },
            {
                feature: 'presence-gate',
                without: 'Idle notices also arrive while you sit at the computer.',
                startsOff: 'It drops notices, so decide first whether you want them while you are at the computer.',
            },
            {
                feature: 'tools-telegram',
                without: 'Claude cannot send project files to Telegram.',
                startsOff: 'Claude could send project files out of your computer. It works only with Telegram set up.',
            },
            {
                feature: 'secrets-op',
                without: 'Chat tokens cannot be read from 1Password.',
                startsOff: 'It needs the op program, a 1Password service account and references in the config file.',
            },
            {
                feature: 'secrets-helper',
                without: 'Chat tokens cannot come from a command of your own.',
                startsOff: 'It runs a command that you must first name in the config file.',
            },
        ],
        uses: [],
        skills: [
            'configure-notifications',
        ],
    },
    {
        id: 'chat-control',
        title: 'Control a session from chat',
        summary: 'Answer a session from your chat app: your reply is typed into its terminal. Needs setup.',
        group: 'messages',
        core: [
            {
                feature: 'reply-enabled',
                onBecause: 'Reading your replies is the purpose. Only senders you allow can write to the session.',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'reply-stop',
                without: 'A /stop reply is typed as ordinary text and does not interrupt Claude.',
                onBecause: 'It interrupts Claude only when an allowed person replies with exactly /stop.',
            },
            {
                feature: 'channels-ops',
                without: 'A reply that cannot be typed into the session is not tried again, and you cannot list failed ones.',
            },
            {
                feature: 'attention',
                without: 'omc attention still lists waiting sessions, but you cannot answer them from there.',
            },
            {
                feature: 'chat-sessions',
                options: [
                    {
                        name: 'OMC_REPLY_ROUTES',
                    },
                ],
                without: 'You cannot start new Claude sessions from the chat.',
                startsOff: 'Each session started from the chat uses your Claude limit. It needs a chat route in the config file.',
            },
            {
                feature: 'tools-channels',
                options: [
                    {
                        name: 'OMC_REPLY_ROUTES',
                    },
                    {
                        name: 'OMC_ROOM_EVENTS',
                    },
                ],
                without: 'Claude cannot read or post in chat rooms.',
                startsOff: 'It lets Claude post in your chat. Each room needs an entry and a chat route in the config file.',
            },
            {
                feature: 'voice-telegram',
                without: 'You cannot answer Telegram notices by voice.',
                startsOff: 'It needs Telegram notifications (telegram), ffmpeg and a speech recognizer, maybe an outside service.',
            },
            {
                feature: 'raft',
                options: [
                    {
                        name: 'OMC_REPLY_ROUTES',
                    },
                ],
                without: 'New messages wait in Raft until you or Claude look there.',
                startsOff: 'It needs the raft program, a list of allowed senders and a chat route in the config file.',
            },
            {
                feature: 'follow-through',
                without: 'Promises you make in your notification chat are not collected.',
                startsOff: 'It sends chat messages to Claude, which uses your limit, and needs your user id in the config file.',
            },
        ],
        uses: [
            {
                anyOf: [
                    'notify',
                ],
            },
            {
                anyOf: [
                    'telegram',
                    'discord',
                    'slack',
                    'feishu',
                    'relay',
                    'ntfy',
                    'irc',
                    'mattermost',
                    'matrix',
                    'signal',
                    'simplex',
                    'sms',
                    'line',
                    'google-chat',
                    'buzz',
                    'dingtalk',
                    'wecom',
                    'weixin',
                    'nextcloud-talk',
                    'synology-chat',
                    'zalo-bot',
                    'teams',
                    'clickclack',
                    'twitch',
                    'nostr',
                    'qqbot',
                    'whatsapp',
                    'whatsapp-cloud',
                    'zalo-personal',
                    'tlon',
                ],
            },
        ],
        skills: [
            'configure-notifications',
            'follow-through',
        ],
    },
    {
        id: 'session-channel',
        title: 'Send outside events into an open session',
        summary: 'Let code comments, Microsoft 365 or Home Assistant events reach a session started with omc channel.',
        group: 'messages',
        core: [
            {
                feature: 'channel',
                onBecause: 'No event can reach a session without it. Sessions started in the usual way stay as they are.',
            },
        ],
        choices: [
            {
                id: 'event-source',
                title: 'What sends the events',
                pick: 'any',
                of: [
                    {
                        feature: 'channel-inbox',
                    },
                    {
                        feature: 'channel-msgraph',
                    },
                    {
                        feature: 'channel-homeassistant',
                    },
                ],
            },
        ],
        addons: [
            {
                feature: 'watch',
                without: 'No code comments arrive, because omc watch is what finds them.',
            },
        ],
        uses: [],
        skills: [],
    },
    {
        id: 'mail-to-session',
        title: 'Email into an open session',
        summary: 'Let a session receive and answer mail from senders you allow. Needs a mailbox and a start through omc channel.',
        group: 'messages',
        core: [
            {
                feature: 'email',
                onBecause: 'It reads only the mailbox you set up. The tool that answers mail can also post in your chats.',
                options: [
                    {
                        name: 'OMC_CHANNEL_MESSAGE_TOOL',
                    },
                ],
            },
            {
                feature: 'channel-email',
                onBecause: 'It brings the mail into the session; without it nothing arrives.',
            },
        ],
        choices: [],
        addons: [
            {
                feature: 'mail-trigger',
                without: 'A mail cannot start a separate Claude run of its own.',
                startsOff: 'By default each mail the trigger accepts starts a run on your limit; the open session does not get it.',
            },
        ],
        uses: [
            {
                anyOf: [
                    'channel',
                ],
            },
        ],
        skills: [
            'agent-mailbox',
        ],
    },
    {
        id: 'home-assistant',
        title: 'Home Assistant',
        summary: 'Let Claude read and control your smart home through Home Assistant. Needs an access token.',
        group: 'messages',
        core: [
            {
                feature: 'homeassistant',
                onBecause: 'It talks only to your own Home Assistant, but there Claude can switch real devices.',
            },
        ],
        choices: [],
        addons: [],
        uses: [],
        skills: [],
    },
    {
        id: 'session-summary',
        title: 'Summary when a session ends',
        summary: 'Save or send a few facts about each finished session. Older setting, removed in the next major version.',
        group: 'messages',
        core: [],
        choices: [
            {
                id: 'summary-target',
                title: 'Where the summary goes',
                pick: 'any',
                of: [
                    {
                        feature: 'stop-callback-file',
                    },
                    {
                        feature: 'stop-callback-telegram',
                    },
                    {
                        feature: 'stop-callback-discord',
                    },
                    {
                        feature: 'stop-callback-slack',
                    },
                ],
            },
        ],
        addons: [],
        uses: [],
        skills: [],
    },
];
export const standalone = [
    {
        feature: 'openclaw',
        kind: 'OWN_SERVICE',
        reason: 'Needs your own OpenClaw, a separate agent program, and a config file that lists the events.',
    },
    {
        feature: 'presence-hint',
        kind: 'GENERAL_RULE',
        reason: 'Tells Claude whether you are at the computer; no chat app is needed.',
    },
    {
        feature: 'deck',
        kind: 'OWN_SERVICE',
        reason: 'Needs a Stream Deck and the cmux terminal, and you assign the keys yourself.',
    },
    {
        feature: 'observer',
        kind: 'OWN_SERVICE',
        reason: 'Runs as its own command, omc observe, and needs a Slack or iMessage connection.',
    },
    {
        feature: 'tools-homeassistant',
        kind: 'SINGLE_TOOL',
        reason: 'Turns on the tools only; the main Home Assistant switch already includes them.',
    },
];
