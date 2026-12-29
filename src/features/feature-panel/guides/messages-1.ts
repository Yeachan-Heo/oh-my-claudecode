import type { GuideFile } from '../types.js';

export const guide: GuideFile = {
  bundles: {
    'chat-notifications': {
      does: 'OMC posts a short message in the chat app you pick when a Claude session starts, when Claude finishes and waits for you, and when the session ends. Each message names the project. You are also told when Claude Code shortens a long conversation. A local list shows what was sent.',
      when: 'You start a long task, walk away from the computer and want your phone to tell you when Claude stops.',
      after: 'Nothing is sent until the app you pick has its token or address. The setup skill asks which events to report: by default it turns on session end and questions and turns the start message off. Without the skill, questions are not reported. To answer from the chat, also turn on Reply to notifications.',
      youNeed: 'A bot token and chat id, or a webhook (a web link that accepts messages), from your app. The skill /oh-my-claudecode:configure-notifications guides you through Telegram, Discord, Slack and webhooks.',
    },
  },
  features: {
    notify: {
      does: 'Reports three moments of a session. The start message gives the project and time, the end message the duration and reason, and the idle message says Claude has finished and waits for you. In tmux, a program that keeps terminals running, the last two also show terminal lines.',
      when: 'Claude works for twenty minutes in another window and you want to know the moment it stops.',
      example: 'Claude finishes its answer in the project shop. The chat shows "Session Idle", "Claude has finished and is waiting for input" and the project name.',
      after: 'In tmux up to 15 terminal lines leave your computer; OMC_NOTIFY_VERBOSITY=minimal removes them. Start and idle messages need OMC installed as a plugin. Idle messages come at most once a minute per project. The skill configure-notifications also turns on questions. omc notify send works even when this is off.',
      with: [
        { feature: 'telegram', why: 'One chat app must be set up, for example this one.' },
        { feature: 'reply-enabled', why: 'Types your answers from the chat into the session.' },
        { feature: 'presence-gate', why: 'Holds idle notices back while you are at the computer.' },
      ],
    },
    telegram: {
      does: 'A Telegram bot that you create writes the notices to you or to a group. You make the bot by writing to @BotFather, Telegram\'s own helper. OMC needs the token you get there and the id of your chat.',
      when: 'You want the notices in a private chat on your phone, without a team server or workspace.',
      example: 'Create a bot with @BotFather in Telegram, send it /start, then run /oh-my-claudecode:configure-notifications telegram and paste the token and chat id.',
      after: 'Notices go to one chat. Replies need Reply to notifications. In a private chat with the bot they then work at once; in a group OMC accepts them only from the Telegram user ids listed in OMC_REPLY_TELEGRAM_USER_IDS.',
      with: [
        { feature: 'tools-telegram', why: 'Claude can send project files to the same chat.' },
        { feature: 'reply-enabled', why: 'Your replies to the bot are typed into the session.' },
      ],
    },
    discord: {
      does: 'Posts the notices in a Discord channel. There are two ways to connect: a webhook, which is a link you copy from the server settings, or a bot with its token and the channel id. The webhook is quicker to set up but only sends. A notice can ping a chosen person or role.',
      when: 'You already use a Discord server and want a separate channel there for what your sessions do.',
      example: 'In Discord open Server Settings > Integrations > Webhooks, copy the link, then run /oh-my-claudecode:configure-notifications discord and paste it.',
      after: 'Discord takes at most 2000 characters, so OMC cuts longer notices. If you set up both the webhook and the bot, every notice arrives twice. Replies need the bot, Reply to notifications, and a list of the Discord user ids that may answer.',
      with: [
        { feature: 'reply-enabled', why: 'With a bot, your replies in the channel are typed into the session.' },
      ],
    },
    slack: {
      does: 'Your Slack channel gets the notices, through a link or through a Slack app. The link, called an incoming webhook, is quicker to set up but only sends. The app posts as a bot and needs a bot token and the channel id. A notice can mention a person, a group or the whole channel.',
      when: 'Your team works in Slack, and a shared channel should show when a long Claude run has finished.',
      example: 'Create an incoming webhook in Slack, copy its https://hooks.slack.com link, then run /oh-my-claudecode:configure-notifications slack and paste it.',
      after: 'If you set up both the webhook and the bot, every notice arrives twice. OMC does not shorten long notices for Slack. Replies need the app with a bot token and an app-level token, Reply to notifications, Node.js 22 or later, and a list of the Slack user ids that may answer; without the list every reply is rejected.',
      with: [
        { feature: 'reply-enabled', why: 'With both app tokens, your replies are typed into the session.' },
      ],
    },
    webhook: {
      does: 'Your own server or automation tool gets every notice and decides what to do with it. A webhook is a web address that accepts messages. OMC sends the notice there as JSON, a text format that programs read easily, and you can define its fields yourself.',
      when: 'The end of a session should switch on a lamp, add a row to a table or reach a chat app that OMC does not support.',
      example: 'Run /oh-my-claudecode:configure-notifications webhook and set the address. When a session ends, your server gets event, message, project_name and duration_ms.',
      after: 'OMC\'s standard data includes the session id and the full path of the project folder. The address must use https. In .omc-config.json both notifications and its webhook part need enabled: true. A failed send is lost unless Retry failed webhook sends is on. You cannot answer a notice this way.',
      with: [
        { feature: 'notify-outbox', why: 'Keeps a notice while your server is down and sends it again.' },
      ],
    },
    feishu: {
      does: 'A bot in your Feishu or Lark group writes the notices there. Feishu is ByteDance\'s work chat; its international version is called Lark. You create an app in its developer console and give OMC the app id, the app secret and the id of the chat.',
      when: 'Your team already talks in Feishu or Lark and should see there when a long Claude run ends.',
      after: 'For Lark set OMC_FEISHU_DOMAIN=lark; otherwise OMC contacts the Feishu server. The bot must be in the group and its app needs the im:message permission. Replies count only from people listed in OMC_FEISHU_AUTHORIZED_OPEN_IDS, and only when they mention the bot and reply to a notice.',
      with: [
        { feature: 'reply-enabled', why: 'Types a reply from the group into the session that sent the notice.' },
        { feature: 'secrets-op', why: 'The app secret can come from 1Password instead of your settings.' },
      ],
    },
    relay: {
      does: 'The computer where Claude works never sees your chat token. It passes the notices to a connector, a small OMC server that you run elsewhere. The connector holds the bot token of Telegram, Discord or Slack and writes to that chat.',
      when: 'Claude runs on a rented or shared server, and you do not want to leave your Telegram bot token there.',
      example: 'Where the token is: omc relay connector serve --config <file> --enroll-token-env <variable>. Where Claude works: omc relay enroll --url <address> --token <same value>.',
      after: 'Notices arrive only while the connector runs. Its address goes into notifications.adapters.relay.url in .omc-config.json and must use https if it is on another machine. It writes to Telegram unless you set platform there. Both machines need the omc command. Repliers must be listed in OMC_RELAY_ALLOWED_USERS.',
      with: [
        { feature: 'notify-outbox', why: 'Keeps notices the connector did not accept and sends them again.' },
        { feature: 'reply-enabled', why: 'Brings replies from the chat back through the connector.' },
      ],
    },
    ntfy: {
      does: 'Notices pop up on your phone or desktop through ntfy, an open-source push service. You make up a topic, which is the name of a channel, and subscribe to it in the ntfy app. OMC uses the public server ntfy.sh unless you set your own.',
      when: 'You want your phone to buzz when Claude stops, but no new chat account, bot or workspace.',
      example: 'Set OMC_NTFY_TOPIC=shop-7f3k9q2x and subscribe to shop-7f3k9q2x in the ntfy app. The next session notice appears on your phone.',
      after: 'On ntfy.sh anyone who knows the topic name can read your notices, so choose a long random one. To write back you need Reply to notifications, OMC_NTFY_TOKEN, the topic in OMC_NTFY_ALLOWED_USERS and a chat route (OMC_REPLY_ROUTES=1). Everyone who can publish to the topic can then write to the session too.',
      with: [
        { feature: 'reply-enabled', why: 'Reads what you publish to the topic from your phone.' },
      ],
    },
    irc: {
      does: 'For each notice a bot joins your IRC channel, writes the text line by line and leaves. IRC is a simple, long-established kind of chat that some open-source projects still use. You set the server, a nickname for the bot and the channel.',
      when: 'Your project meets in an IRC channel, and people there should see that a Claude run has ended.',
      after: 'Everyone in the channel sees the notices. OMC writes at most 8 lines per notice and cuts the rest. If you list several channels, only the first gets notices. To write to a session you need Reply to notifications, your name in OMC_IRC_ALLOWED_USERS and a chat route (OMC_REPLY_ROUTES=1).',
      with: [
        { feature: 'reply-enabled', why: 'Keeps a bot in the channel that reads what you write.' },
      ],
    },
    mattermost: {
      does: 'A Mattermost bot writes the notices in a channel you choose. Mattermost is a team chat that companies can run on their own servers. You need the server address, an access token for the bot and the channel id.',
      when: 'Your company does not allow outside chat services, but everyone has Mattermost open.',
      after: 'All members of the channel can read the notices. To answer, write in the thread of a notice. That needs Reply to notifications, Node.js 22 or later and your Mattermost user id in OMC_MATTERMOST_ALLOWED_USERS. Answers written while the connection was down are not read later.',
      with: [
        { feature: 'reply-enabled', why: 'Types your answer in a notice\'s thread into its session.' },
      ],
    },
    matrix: {
      does: 'Notices appear in a Matrix room, which you can read in apps such as Element. Matrix is an open chat network: you can use a public server or run your own. OMC needs the server address, an access token for the bot and the room id.',
      when: 'You have Element on your phone and want session news in a room of its own.',
      after: 'Notices are not end-to-end encrypted, and with OMC_MATRIX_E2EE_MODE=required nothing is sent at all. To answer, reply to a notice; this needs Reply to notifications and your Matrix id in OMC_MATRIX_ALLOWED_USERS. A thumbs up or down on an approval request then counts as your decision.',
      with: [
        { feature: 'reply-enabled', why: 'Reads your replies and thumbs from the room.' },
      ],
    },
    signal: {
      does: 'Notices arrive as private Signal messages on the phone number you set. OMC does not talk to Signal itself. It uses signal-cli, a separate program that you install and link to a Signal number, and that number sends the messages.',
      when: 'You want news from Claude in a private messenger and not in a work chat.',
      after: 'Nothing arrives while signal-cli is not running (signal-cli daemon --http). Replies need Reply to notifications and your number in OMC_SIGNAL_ALLOWED_USERS. They must come from a different number than the one that sends, unless Signal notes to self is on. Messages in groups are ignored.',
      with: [
        { feature: 'reply-enabled', why: 'Types your Signal reply to a notice into its session.' },
        { feature: 'sms', why: 'Both use port 8080 by default; set OMC_SMS_WEBHOOK_PORT to another one.' },
      ],
    },
    simplex: {
      does: 'Notices reach you in SimpleX Chat, a messenger that needs no phone number and no user account. OMC hands them to the simplex-chat program on this computer, which sends them to every contact you list.',
      when: 'You avoid messengers that ask for a phone number and already use SimpleX.',
      after: 'Everyone in OMC_SIMPLEX_ALLOWED_USERS gets all notices and may also reply; the list takes numeric contact ids. The program must be running, started with simplex-chat -p 5225, and you need Node.js 22 or later. To answer, quote a notice. With several contacts, only the first one can answer this way.',
      with: [
        { feature: 'reply-enabled', why: 'Types a quoted reply into the session that sent the notice.' },
      ],
    },
    sms: {
      does: 'Notices come as ordinary text messages, so the phone needs no internet and no chat app. Twilio, a paid service that sends messages for programs, delivers them. You need its account id and token, a Twilio phone number and the number that gets the messages.',
      when: 'You will be somewhere without mobile data and still want to know that the long run is over.',
      after: 'Twilio charges for every message, and a long notice is sent as several. Its text and both phone numbers go to Twilio. To write back you need Reply to notifications, a public address Twilio can call (OMC_SMS_WEBHOOK_URL), your number in OMC_SMS_ALLOWED_USERS and a chat route (OMC_REPLY_ROUTES=1).',
      with: [
        { feature: 'presence-gate', why: 'Skips idle notices while you are at the computer, so you pay for fewer.' },
        { feature: 'reply-enabled', why: 'Receives the texts you send to the Twilio number.' },
        { feature: 'signal', why: 'Both use port 8080 by default; set OMC_SMS_WEBHOOK_PORT to another one.' },
      ],
    },
    line: {
      does: 'A LINE bot sends the notices to you, to a group or to a room. LINE is a messenger used mostly in Japan, Taiwan and Thailand. You create the bot in the LINE developer console and give OMC its access token and the id of the chat.',
      when: 'The people you work with write on LINE, and session news should land in the same app.',
      after: 'After you write to the bot, the next idle notice of that session comes back as the answer to you, not to the usual chat. Writing needs Reply to notifications, a public address that leads to port 8646 here, OMC_LINE_CHANNEL_SECRET, your id in OMC_LINE_ALLOWED_USERS and a chat route (OMC_REPLY_ROUTES=1).',
      with: [
        { feature: 'reply-enabled', why: 'Receives what you write to the bot.' },
      ],
    },
    'google-chat': {
      does: 'Notices appear in a space, which is what Google Chat calls a group chat. When Claude asks one question with fixed answers, the notice has a button for each answer. OMC needs a service account key file, the id of the space and a Pub/Sub subscription from Google Cloud.',
      when: 'Your company runs on Google Workspace, and one space there should follow what Claude is doing.',
      after: 'The subscription, through which Google passes messages to OMC, is required even if you never reply. A long notice is split into several messages; reply in the thread under the last one. Replies and buttons need Reply to notifications and your email address in OMC_GOOGLE_CHAT_ALLOWED_USERS.',
      with: [
        { feature: 'reply-enabled', why: 'Makes the answer buttons and thread replies work.' },
      ],
    },
    buzz: {
      does: 'Notices are posted in a channel of Buzz, a team workspace you can host yourself. Buzz is built on Nostr, a network where a pair of keys takes the place of an account. OMC posts through the buzz command line program, which must be installed on this computer.',
      when: 'Your team has its own Buzz workspace and wants Claude\'s sessions visible in one of its channels.',
      after: 'Make a separate key for OMC and add it to the workspace and the channel. OMC gives the private key only to the buzz program. Replies need Reply to notifications and the public key of each sender in OMC_BUZZ_ALLOWED_USERS, in lowercase hex; a key in the npub form is never recognised.',
      with: [
        { feature: 'reply-enabled', why: 'Types your reply in the channel into the session.' },
      ],
    },
    dingtalk: {
      does: 'A DingTalk robot sends you the notices in a private chat. DingTalk is Alibaba\'s work messenger. The robot can write only after you have written to it. You create an app with a robot there and give OMC its AppKey and AppSecret.',
      when: 'Your team works in DingTalk, and you have the robot\'s chat open during the day anyway.',
      after: 'Your message lets the robot write only for a time DingTalk sets; then notices stop until you write again. Messages in groups do not count. It needs Reply to notifications, Node.js 22 or later and your staff id in OMC_DINGTALK_ALLOWED_USERS. If several people write to the robot, only the latest gets the notices.',
      with: [
        { feature: 'reply-enabled', why: 'Required: it receives the message that lets the robot write to you.' },
      ],
    },
    wecom: {
      does: 'Each person you list gets the notices as messages from your own app in WeCom, the company version of WeChat. OMC needs the company id, the app\'s agent id and its secret; you find them in the WeCom admin console.',
      when: 'Your company uses WeCom, and you want to hear about finished runs away from your desk.',
      after: 'With no name in OMC_WECOM_ALLOWED_USERS nothing is sent; the list sets who gets notices and who may write back. Writing back also needs Reply to notifications, a public address WeCom can call, the callback values OMC_WECOM_TOKEN, OMC_WECOM_ENCODING_AES_KEY and OMC_WECOM_PORT, and a chat route (OMC_REPLY_ROUTES=1).',
      with: [
        { feature: 'reply-enabled', why: 'Receives what you write to the app in WeCom.' },
      ],
    },
    weixin: {
      does: 'A WeChat bot sends the notices to every user you list. The bot runs on iLink, Tencent\'s service for WeChat bots. OMC needs the token of the bot and the ids of the users.',
      when: 'WeChat is the app you look at most often, and session news should be there too.',
      after: 'Every user in OMC_WEIXIN_ALLOWED_USERS gets all notices and may write to the bot; with an empty list nothing is sent. If sending to one user fails, the users after that one get nothing. Your messages reach a session only with Reply to notifications and a chat route (OMC_REPLY_ROUTES=1).',
      with: [
        { feature: 'reply-enabled', why: 'Reads what you write to the bot.' },
      ],
    },
    'nextcloud-talk': {
      does: 'A bot writes the notices in a Nextcloud Talk conversation. Talk is the chat inside Nextcloud, a file and office server that people and companies host themselves. OMC needs the server address, the id of the conversation and the secret of the bot.',
      when: 'You already run Nextcloud at home or at work and want no further chat service for this.',
      after: 'OMC does not create the bot: it must exist in Nextcloud Talk with the same secret. To write to a session you need Reply to notifications, a way for the Nextcloud server to reach port 8647 on this computer, your user name in OMC_NEXTCLOUD_TALK_ALLOWED_USERS and a chat route (OMC_REPLY_ROUTES=1).',
      with: [
        { feature: 'reply-enabled', why: 'Receives the messages Nextcloud passes on from the conversation.' },
      ],
    },
    'synology-chat': {
      does: 'Notices show up in Synology Chat, the team chat that runs on a Synology storage device (NAS). In Synology Chat you create an incoming webhook, a link that accepts messages, and give that link to OMC.',
      when: 'Your office keeps its files and its chat on a Synology device, and you want Claude\'s news there as well.',
      after: 'The link must use https. Anyone who has it can post in your chat, so keep it private. To write to a session you need Reply to notifications, an outgoing webhook to port 8648 on this computer, its token in OMC_SYNOLOGY_CHAT_TOKEN, your id in OMC_SYNOLOGY_CHAT_ALLOWED_USERS and a chat route (OMC_REPLY_ROUTES=1).',
      with: [
        { feature: 'reply-enabled', why: 'Receives the messages of your outgoing webhook.' },
      ],
    },
    'zalo-bot': {
      does: 'A Zalo bot sends the notices to one chat. Zalo is a messenger used mostly in Vietnam. The bot uses Zalo\'s own bot service, so your personal account is not involved. OMC needs the bot token and the id of the chat.',
      when: 'You use Zalo every day and want the notices from a separate bot, not from your own account.',
      after: 'One chat gets all notices. To write to a session you need Reply to notifications, a public address that leads to port 8649 on this computer, the secret of that connection in OMC_ZALO_BOT_SECRET, your Zalo id in OMC_ZALO_BOT_ALLOWED_USERS and a chat route (OMC_REPLY_ROUTES=1). Only text is read.',
      with: [
        { feature: 'zalo-personal', why: 'The alternative: your own Zalo account through an unofficial program.' },
        { feature: 'reply-enabled', why: 'Receives what you write to the bot in Zalo.' },
      ],
    },
    teams: {
      does: 'A bot in Microsoft Teams posts the notices in the chat you choose. A request for approval comes as a card with Approve and Deny buttons. You register the bot with Microsoft and give OMC its app id, its password, the id of your organisation (tenant) and the id of the chat.',
      when: 'Your company uses Teams, and you want to approve a waiting step from your phone during a meeting.',
      after: 'Nothing is sent until a person you listed has written to the bot in that chat while Reply to notifications was on. Microsoft must be able to reach port 8650 on this computer through a public address. The list is OMC_TEAMS_ALLOWED_USERS; an entry is the tenant id, a colon and the user object id.',
      with: [
        { feature: 'reply-enabled', why: 'Required: the bot must receive a message before it can send one.' },
      ],
    },
    clickclack: {
      does: 'A bot posts the notices in a channel on your ClickClack server. ClickClack is a chat server that OMC reaches at the address you set. Besides the address, OMC needs a bot token and the id of the channel.',
      when: 'Your group chats on a ClickClack server, and one channel should follow Claude\'s work.',
      after: 'People in the channel can read every notice. To write to a session from there you need Reply to notifications, the workspace id in OMC_CLICKCLACK_WORKSPACE, your user id in OMC_CLICKCLACK_ALLOWED_USERS and a chat route (OMC_REPLY_ROUTES=1).',
      with: [
        { feature: 'reply-enabled', why: 'Reads what you write in the workspace.' },
      ],
    },
    twitch: {
      does: 'Viewers of a Twitch channel see the notices in its live chat. Twitch is a site for live video. OMC signs in as a bot account and needs its login name, its access token (OAuth) and the name of the channel.',
      when: 'You stream your coding, and viewers should see in the chat when Claude has finished a task.',
      after: 'The chat is public: anyone can read the project name and, in tmux, terminal lines. OMC_NOTIFY_VERBOSITY=minimal leaves the lines out. Each line of a notice is one chat message. To write to a session you need Reply to notifications, your login in OMC_TWITCH_ALLOWED_USERS and a chat route (OMC_REPLY_ROUTES=1).',
      with: [
        { feature: 'reply-enabled', why: 'Reads chat messages from the logins you allow.' },
      ],
    },
  },
  options: {
    OMC_FEISHU_CONSUME: 'Turn it on if you approve steps from Feishu. It needs Reply to notifications, Feishu inbox and omc lark, the lark-cli program and your id in OMC_FEISHU_AUTHORIZED_OPEN_IDS. Without them, requests arrive as plain text.',
    OMC_FEISHU_PROVIDER: 'For people who give Claude work from Feishu. Each message passed to a session is saved and gets a reaction in the chat; omc lark inbox lists and answers them. Saving needs Reply to notifications and a chat route (OMC_REPLY_ROUTES=1).',
    OMC_NTFY_MARKDOWN: 'Turn it on if your ntfy app shows Markdown, a way to mark bold text and lists with signs such as ** and -. An app that does not support it shows the signs themselves.',
    OMC_IRC_TLS: 'Turn it off only for a server that offers no encrypted connection. Your messages and the server password then travel as plain text. Unless you set OMC_IRC_PORT, the port changes from 6697 to 6667.',
    OMC_SIGNAL_SELF_CHAT: 'For people with only one Signal number. Notices land in your Note to Self chat, and only what you write there is read. Set OMC_SIGNAL_RECIPIENT to the same number as OMC_SIGNAL_ACCOUNT, otherwise nothing is sent.',
    OMC_SMS_INSECURE_NO_SIGNATURE: 'Leave it off unless you develop the SMS part of OMC. Twilio signs each message it passes on; without that check any program on your computer can pose as your phone. It is refused when OMC listens to other machines.',
    OMC_WEIXIN_TOKEN: 'WeChat notifications do nothing without it. You set it yourself as an environment variable; this panel cannot write it and always shows it as off. Keep it private: whoever has it can write as your bot.',
    OMC_TEAMS_REQUIRE_MENTION: 'On by default. Turn it off if the bot should read every message that the people you allowed write in a group, for example in a channel made only for Claude. Private chats and the approval buttons never need a mention.',
  },
};
