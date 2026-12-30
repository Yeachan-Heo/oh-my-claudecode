export const guide = {
    bundles: {},
    features: {
        nostr: {
            does: 'A private message in your Nostr app tells you what the session did. Nostr is an open network whose messages travel through servers called relays. OMC needs a secret key for the bot that writes, the addresses of the relays and your public key.',
            when: 'You already read private messages in a Nostr app and want no account with a chat company for this.',
            after: 'Relays cannot read the text but see who writes to whom. Your app must show NIP-04 messages. Give keys as 64 hex characters, not npub or nsec. To answer, turn on Reply to notifications and put your public key in OMC_NOSTR_ALLOWED_USERS. Then add a chat route with activation always: see Replies on the Docs page below.',
            with: [
                { feature: 'reply-enabled', why: 'Reads your Nostr message. Its chat routes decide which session gets it.' },
            ],
        },
        qqbot: {
            does: 'Your own QQ bot writes the notices to one person or one group. It uses the official QQ interface for bots, so your personal account is not involved. OMC needs the app id and the secret of the bot, and the id of the chat. In a group it reads only messages that mention it.',
            when: 'Your team talks in a QQ group, and everyone there should see that a long run has ended.',
            after: 'The chat id is the openid QQ gives your bot, not a QQ number: c2c:<openid> or group:<openid>. Group owners must let the bot post on its own. To answer, turn on Reply to notifications and put your openid in OMC_QQBOT_ALLOWED_USERS. Then add a chat route with activation always: see Replies on the Docs page below.',
            with: [
                { feature: 'reply-enabled', why: 'Reads your QQ message. Its chat routes decide which session gets it.' },
            ],
        },
        whatsapp: {
            does: 'A WhatsApp account that you link by scanning a QR code sends the notices to the person or group in OMC_WHATSAPP_HOME_CHANNEL. It uses Baileys, not made by WhatsApp. The code is notify/whatsapp-auth/pairing-qr.txt in ~/.local/state/omc (Linux) or ~/.omc/state (macOS, Windows).',
            when: 'You want the notices in WhatsApp, have no Meta business account and own a spare phone number.',
            after: 'Ban risk: use a spare number. First run omc setup whatsapp --accept-ban-risk, then scan the QR code, made while Reply to notifications is on. To answer, put your id in OMC_WHATSAPP_ALLOWED_USERS. Then add a chat route to your session, with activation always: see Replies on the Docs page below. Groups are not read.',
            with: [
                { feature: 'reply-enabled', why: 'Required for linking the account: it creates the QR code you scan.' },
                { feature: 'whatsapp-cloud', why: 'The official alternative: a business number from Meta, no personal account.' },
            ],
        },
        'whatsapp-cloud': {
            does: 'A business number that you register with Meta sends the notices to your WhatsApp. Approval requests come with Approve and Deny buttons. OMC needs the id of that number, an access token and the phone number that should get the messages.',
            when: 'You want to approve a waiting step in WhatsApp and do not want to risk a personal account.',
            example: 'Run omc notify setup whatsapp-cloud. It prints what to create at Meta, which values to set and which web address to enter there.',
            after: 'Notices arrive only within 24 hours of your last message to the business number; then Meta refuses them until you write again. Answers need Reply to notifications, a public https address for port 8652 here, the app secret, a verify token, the business account id and your number in OMC_WHATSAPP_CLOUD_ALLOWED_USERS.',
            with: [
                { feature: 'reply-enabled', why: 'Passes your answers and button taps to the session that sent the notice.' },
                { feature: 'whatsapp', why: 'The alternative without a business number: unofficial, with a risk for the account.' },
            ],
        },
        'zalo-personal': {
            does: 'Notices go from a personal Zalo account, linked by QR code, to a person or, with OMC_ZALO_PERSONAL_HOME_TYPE=group, one group. The library, zca-js, is not made by Zalo. The code is notify/zalo-personal/pairing-qr.png in ~/.local/state/omc (Linux) or ~/.omc/state (macOS, Windows).',
            when: 'You use Zalo, do not want to set up a bot there and have a second account that can send the notices.',
            after: 'Zalo can restrict such an account, so link a spare one. Nothing is sent until you scan the QR code, which is made while Reply to notifications is on. To answer Claude, put your id in OMC_ZALO_PERSONAL_ALLOWED_USERS. Then add a chat route to your session, with activation always: see Replies on the Docs page below.',
            with: [
                { feature: 'reply-enabled', why: 'Required for linking the account: it creates the QR code you scan.' },
                { feature: 'zalo-bot', why: 'The official alternative: Zalo\'s bot service, no personal account.' },
            ],
        },
        tlon: {
            does: 'One Urbit ship writes the notices to another as private messages, which you read in Tlon. Urbit is a network where each person has a server of their own, called a ship. OMC needs the web address, the name and the access code of the sending ship, and the name of yours.',
            when: 'You read Tlon every day and have a second ship that can write to you as a bot.',
            after: 'The access code (+code) signs OMC in to the sending ship, so keep it secret and use https outside your own network. To answer, turn on Reply to notifications and put your ship\'s name with ~ in OMC_TLON_ALLOWED_USERS. Then add a chat route with activation always: see Replies on the Docs page below. Groups are not read.',
            with: [
                { feature: 'reply-enabled', why: 'Reads your Tlon message. Its chat routes decide which session gets it.' },
            ],
        },
        'notify-compaction': {
            does: 'You get one message each time Claude Code starts to replace the older part of a long conversation with a summary (compaction). It says whether this was automatic or asked for.',
            when: 'A task runs for hours without you, and you want to know when to check that Claude still follows your first instructions.',
            after: 'The message comes at the start of compaction and does not say what was left out. The session continues by itself. You get it even with OMC_NOTIFY_VERBOSITY=minimal, the setting for the fewest details.',
            with: [
                { feature: 'notify', why: 'Turning it off also stops these messages.' },
            ],
        },
        'event-ledger': {
            does: 'Each time a chat app accepts a notice, OMC writes one line to a file on your computer: the event, time, session and project, with a few words to search by. The text of the message is not stored.',
            when: 'You did not see a notice and want to check whether OMC sent it at all.',
            example: 'omc ledger query --event session-end lists the end notices with their time, session and project.',
            after: 'If OMC tries to send the same session-end notice again, the second one is dropped. Idle notices are only listed, so a repeated one still arrives. Only the last 7 days can be queried; older lines shrink to session summaries kept up to 90 days. A notice no app accepted leaves no line.',
            with: [
                { feature: 'notify', why: 'Its delivered notices are what the list records.' },
            ],
        },
        'notify-send': {
            does: 'Claude, or a script of yours, can write any text to your chat apps at any moment, not only when a session starts or ends. The text comes from the command itself or from a file.',
            when: 'You want a message at a point you choose, for example when a deployment is finished or a test has failed.',
            example: 'Tell Claude: when the tests pass, run omc notify send "Tests passed" --to telegram. The text appears in your Telegram chat.',
            after: 'Every message must name an app after --to, and that app must be set up. The text of any file Claude can read may leave your computer; the option Read --file only inside the project stops that for --file, not for piped text. The command keeps working when Session notifications is off.',
            with: [
                { feature: 'telegram', why: 'A message needs a chat app that is set up, for example this one.' },
            ],
        },
        'notify-last-reply': {
            does: 'Normally the idle message says only that Claude has finished, and in tmux adds recent terminal lines. Now it carries the answer itself, up to 1500 characters, instead of those lines, so you can read the result in the chat.',
            when: 'You are away from the computer and want to decide from your phone whether the answer needs you now.',
            after: 'Longer answers are cut. Tokens in a format OMC knows are hidden, but any other private text in the answer does leave your computer. It has no effect with OMC_NOTIFY_VERBOSITY=minimal. Start and end messages do not change.',
            with: [
                { feature: 'notify', why: 'The answer is added to its idle message.' },
            ],
        },
        'notify-outbox': {
            does: 'When your own server (its address is called a webhook) or a relay does not accept a notice, for example because it is down, OMC saves the notice in a file and sends it again. A relay is a connector you run between OMC and a chat.',
            when: 'Your own server collects the notices, is restarted now and then, and must not miss any of them.',
            after: 'Messages to Telegram, Discord and other apps are not repeated. There is no timer: OMC tries right after the failure, after a later webhook send that works, or when you run omc relay flush. After 7 days it gives up. A webhook with custom headers is never saved, and a webhook error such as 404 is not retried.',
            with: [
                { feature: 'webhook', why: 'Its failed messages are saved and sent again.' },
                { feature: 'relay', why: 'Messages its connector did not accept are saved too.' },
            ],
        },
        'presence-gate': {
            does: 'Before an idle notice goes out, OMC checks how long ago you last typed or moved the mouse. In tmux it looks only at your activity in the tmux terminal. If you were active in the last two minutes, the notice is skipped. If you are away, it is sent as usual.',
            when: 'Your phone buzzes after every answer although you are sitting in front of the session.',
            after: 'A skipped notice is not sent later. OMC_PRESENCE_SKIP_EVENTS=session-idle,session-end skips end notices as well; questions and approval requests always go out. It works in tmux, on macOS, on Windows, and on a Linux desktop with xprintidle. Where OMC cannot tell, it sends the notice.',
            with: [
                { feature: 'notify', why: 'It decides which of these notices reach the chat.' },
            ],
        },
        'tools-telegram': {
            does: 'Claude gets the tool telegram_send_file. It sends one project file, with a caption if needed, to the Telegram chat set up for notices. Images can go as photos, MP4 files as videos and Ogg files as voice notes.',
            when: 'You want a report, a screenshot or a finished build on your phone without opening the computer.',
            example: 'Ask Claude: draw the sales chart and send it to Telegram as an image. The picture appears in the chat.',
            after: 'The tool appears after you restart Claude Code. It refuses files over 50 MB, files outside the project, .env files, .pem and id_rsa keys and the .git, .omc and .claude folders. It does not recognise other private files and would send them.',
            with: [
                { feature: 'telegram', why: 'It uses the same bot token and chat id.' },
            ],
        },
        'secrets-op': {
            does: 'Your chat tokens stay in the password manager 1Password. The file ~/.claude/.omc-config.json holds only a reference under secrets.op, such as op://vault/item/field, and OMC asks 1Password\'s command line program, op, for the value when it needs it.',
            when: 'You already use 1Password and do not want a bot token as plain text in a settings file.',
            after: 'Among chat apps it covers the tokens and webhook links of Telegram, Discord and Slack and the Feishu app secret. It needs a 1Password service account token in ~/.omc/secrets/op-token that only you can read. If op fails or takes over a second, that notice may not arrive. A token in the settings or shell normally wins.',
            with: [
                { feature: 'telegram', why: 'Its bot token can come from 1Password.' },
                { feature: 'discord', why: 'Its webhook link or bot token can come from 1Password.' },
                { feature: 'slack', why: 'Its webhook link and tokens can come from 1Password.' },
            ],
        },
        'secrets-helper': {
            does: 'Your chat tokens can stay in any password manager that a command can read. OMC runs the command you wrote under secrets.command in ~/.claude/.omc-config.json and takes the tokens it prints, one NAME=value on each line.',
            when: 'Your bot token is in pass or the macOS Keychain, and you do not want a second copy in a settings file.',
            example: 'Your script prints OMC_TELEGRAM_BOT_TOKEN=123:abc. The next notice uses that token, and no settings file contains it.',
            after: 'Write the command as a JSON list of words. Expect it to run for each notice; if it takes over a second, that notice may not arrive. A token already in the settings or shell normally wins. From chat apps, only the tokens and webhook links of Telegram, Discord and Slack and the Feishu app secret are read.',
            with: [
                { feature: 'telegram', why: 'Its bot token can come from the command.' },
                { feature: 'discord', why: 'Its webhook link or bot token can come from the command.' },
                { feature: 'slack', why: 'Its webhook link and tokens can come from the command.' },
            ],
        },
    },
    options: {
        OMC_NOTIFY_SEND_FILE_IN_PROJECT: 'Turn it on if Claude may send messages: without it, omc notify send --file reads any file Claude can open and posts its text. Text typed in the command or piped into it is not checked, so a piped file is still sent.',
    },
};
