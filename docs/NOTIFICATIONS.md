# Chat notification adapters

Chat platforms are adapters under `src/notifications/platforms/`. Each one is off unless its switch is set to `1`:
`OMC_<ID>=1`, with dashes in the id read as underscores (`google-chat` uses `OMC_GOOGLE_CHAT`).

The 27 built-in adapters (`src/notifications/platforms/builtin.ts`) are `relay`, `ntfy`, `irc`, `mattermost`, `matrix`, `signal`,
`simplex`, `sms`, `line`, `google-chat`, `raft`, `buzz`, `dingtalk`, `wecom`, `weixin`, `nextcloud-talk`, `synology-chat`, `zalo-bot`,
`teams`, `clickclack`, `twitch`, `nostr`, `qqbot`, `whatsapp`, `whatsapp-cloud`, `zalo-personal` and `tlon`. Each section below lists the variables the
code reads. `whatsapp-cloud` is described in `docs/REFERENCE.md`.

## Setup

1. Set the adapter's switch and its settings. Except for `relay` (see below), the adapter is configured by these variables alone.
2. Choose the events in `.omc-config.json` (`~/.claude/.omc-config.json`, or `$CLAUDE_CONFIG_DIR/.omc-config.json` when that variable is set). A `notifications` block sets the events; its `enabled` must be a boolean:

```json
{
  "notifications": {
    "enabled": true,
    "events": { "session-end": { "enabled": true } }
  }
}
```

3. `OMC_NOTIFY=0` (set by `omc --notify false`) turns all notifications off, including the Telegram, Discord and Slack targets of the legacy `stopHookCallbacks` block. The `file` target of that block is not a notification: `OMC_NOTIFY=0` does not stop it, and it still writes the session summary to its path.

Which events an active adapter receives is set by the verbosity (`OMC_NOTIFY_VERBOSITY`, or `verbosity` in the
notifications block; default `session`). At `minimal` and `session` it receives session-start, session-end, session-idle,
approval-request, escalation, human-ask and cron-output. `agent` adds agent-call, and `verbose` sends every event except
compact-start. Four events are sent at any verbosity once they are switched on: `ask-user-question` with
`events.ask-user-question.enabled: true`, and `compact-start` with `OMC_NOTIFY_COMPACTION=1` or
`events.compact-start.enabled: true`, and `session-stop` with `events.session-stop.enabled: true`, and `turn-failed` with `events.turn-failed.enabled: true`. An `events` entry with `enabled: false` turns its event off.

`session-stop` is sent when the Stop hook keeps a ralph or autopilot run going, with a session id, once per run; the message names the mode and the iteration (`Iteration: n/max`). It is sent only when the event is enabled under `events` in the notification config (`{"events": {"session-stop": {"enabled": true}}}`); an enabled platform alone does not send it.

`turn-failed` is sent when a turn ends in an API error (the `StopFailure` hook, see [HOOKS.md](HOOKS.md#turn-failed-alert-opt-in-eventsturn-failedenabled)). The message is a `# Turn Failed` heading, the error reason and the project footer. It is sent only when the event is enabled under `events` (`{"events": {"turn-failed": {"enabled": true}}}`); an enabled platform alone does not send it. An agent whose whole process dies does not run the hook, so no alert comes for that. The same session and error code are not sent again for 10 minutes (the key is the team name, `OMC_TEAM_NAME`, or the session id, then the code); the record is `<state root>/state/turn-failed-notified.json`, and entries older than a day are removed. No alert is sent for an off-record session or with `OMC_NOTIFY=0`. The hook sends nothing for an account pool session (`OMC_ACCOUNTS_WORKER_ID`): the pool wrapper sends that alert itself, when the session is not resumed. A chat the session streams to is left out only when all three hold: the failing session has `OMC_CHANNEL_STREAM` set, the reply daemon runs, and that platform's configured chat is one of the stream's targets. An unreadable daemon state leaves every chat in. Other platforms still get the alert.

A Claude worker of `omc team` sends this alert itself, through the platforms that are on for the lead. The lead passes the switches and the profile name, never a token. The worker reads tokens and chat ids when it starts, from `env` in `settings.json` and from the variables your shell startup files export; `.omc-config.json` is read when the alert is sent. A token set only for the one command that started the lead does not reach the workers: put it in one of these places. Workers in containers do not send this alert.

## Who can answer

- A sender must be named in `OMC_<ID>_ALLOWED_USERS` (comma-separated) or in the pairing file. The default is to deny.
  This check applies to inbound messages of every adapter.
- IRC compares nicks without case. Other platforms compare sender ids exactly.
- Pairing: an unknown sender triggers a pairing code that the adapter sends to the owner. The owner approves it with
  `omc notify pair approve <platform> <code>`. The approval adds the sender to `allow-<platform>.json` in the global
  notify state directory.
- `omc notify pair list` prints every chat sender with access: the pairing file, `OMC_<ID>_ALLOWED_USERS`, the reply
  user id lists (`OMC_REPLY_TELEGRAM_USER_IDS`, `OMC_REPLY_DISCORD_USER_IDS`, `OMC_REPLY_SLACK_USER_IDS`, or the same
  lists in `notifications.reply`), the Feishu open ids (`OMC_FEISHU_AUTHORIZED_OPEN_IDS`, `notifications.feishu`, and the
  ids of the active notification profile or of an event entry; the last two count only with `OMC_FEISHU=1`, as the
  listener reads them), the chat routes, the X `allowFrom` authors and the private Telegram chat. Routes are listed
  whether or not `OMC_REPLY_ROUTES=1` is set in the shell; a route row says it works only when the reply listener starts
  with `OMC_REPLY_ROUTES=1`. The private chat id comes from the config or from `OMC_TELEGRAM_CHAT_ID`, and it is listed
  even when the bot token is not known, because the token may come from the secrets helper, which the list does not run.
  Each row shows the date the sender was granted and last used, and where it is listed. Environment entries are read
  from the shell that runs the command, so a running reply listener keeps the values it started with.
- `omc notify pair revoke <platform> <sender>` takes the sender as the list prints it. It removes the sender from the
  pairing file and names each other place that still lists it. It exits 0 only when it removed something and no other
  place lists the sender; remove the sender from the named place and restart the reply listener. A message already in
  the chat is not taken back. `discord` also covers `discord-bot`, and `slack` also covers `slack-bot`.
- Neither command prints tokens or other secrets. A config part that does not parse is reported on stderr and exits 1.
  `list` still prints the environment entries and the other parts; `revoke` names the places that still list the sender,
  but changes nothing while any pairing file or config part does not parse.
- Twitch does not pair; see its section.

## Handoff gate

An adapter's notifications can be held while the user is at the terminal. This is configured per adapter:

- `OMC_<ID>_HANDOFF_IDLE_SECONDS`: digits. Without it, the adapter forwards every notification and
  `OMC_<ID>_HANDOFF_PRESENCE_CMD` is ignored.
- `OMC_<ID>_HANDOFF_PRESENCE_CMD`: a shell command. Exit status 0 sends the notification at once.

With the settings present, the rules are:

- Screen unlocked: the notification is not sent, and it is not sent later.
- Screen locked: the notification is sent at once. On Linux the lock is read from `loginctl` (`LockedHint=yes`) of the user's graphical session
  (`Type=x11`, `wayland` or `mir`); any other session type is unknown. On macOS it is read from `ioreg`.
- Screen state unknown: the notification is sent.
- `IDLE_SECONDS` only switches the gate on. Its value is not read, and there is no countdown.

## Replies

Reply listening is off by default. It is enabled by `OMC_REPLY_ENABLED=true` or `notifications.reply.enabled: true`.
`OMC_REPLY_ENABLED=false` overrides the file.

A session start starts the listener of an adapter only when a `notifications` block in `.omc-config.json`, if present, has `enabled: true` (with `enabled: false` there, `OMC_REPLY_ENABLED=true` starts no listener), and tmux is installed or Herdr is in use (without either, a session start does not start the listener). A reply is injected only into a session that runs in tmux or Herdr. A sender must also pass [Who can answer](#who-can-answer). The relay has its own conditions, see [Relay](#relay).

- A message that replies to a notification OMC sent is matched by its message id to the session that sent that
  notification.
- Other messages reach a session only through a chat route. Routes need `OMC_REPLY_ROUTES=1` and are configured in
  `notifications.reply.routes`. A route names the platform and chat it covers, the senders in its `allowFrom` (required),
  and a target: a `session` or a `pane`. A message outside every route, and not a reply to a notification, is not injected. It gets no
  reply, except that the group persona answers it on a platform adapter that can send to a chat (not Telegram, Discord or Slack) when `OMC_CHANNEL_GROUP_PERSONA=1`. Its files are the exception (`OMC_CHANNEL_MEDIA=1`): when the bot is addressed, the sender gets the refusal `File not taken: reply to a message from OMC, or set up a chat route.` once. The bot is addressed on Telegram in the private chat with the configured chat id, or by a message that names it or replies to it; on Discord, by a message that names it or replies to it; on Slack, in a direct message or by a message that names it. Apart from the Telegram private chat, only an authorized sender gets the refusal. Other adapters send no refusal.
- Activation of a route is `mention` by default: only messages that mention the bot, or reply to its message, are
  injected. `always` injects every message. The first id in `allowFrom` changes the mode with `/activation mention` or
  `/activation always` until the daemon restarts.
- Files on a route: a photo, video, text or Office file in a message the route takes is saved in `<project>/.omc/inbox/<message id>/`,
  the project's `.omc` root (or `OMC_STATE_DIR` when it is set), and the path is given to the session in the text. Only the senders
  in the route's `allowFrom` get their files fetched; any other sender's files are not fetched. Audio is not downloaded on a
  route. A route with `visibleReplies` set to `message_tool` (a room) takes no files and gets `[attachment: omitted]`.
- A refusal for a file on a route (for example `File not taken: this type is not supported. Send an image, MP4, PDF, text or Office file.`)
  is sent only when the activation injects the message: with `mention`, when the message mentions the bot or replies to its message;
  with `always`, for every message. A photo in a group without a mention of the bot gets no reply from the bot, and no refusal.

Example for ntfy, in `.omc-config.json` in the Claude config directory. Start with `OMC_REPLY_ROUTES=1`, and also set `OMC_NTFY=1`, `OMC_NTFY_TOPIC` and `OMC_NTFY_TOKEN` (inbound does not start without the token). Put the topic in `OMC_NTFY_ALLOWED_USERS` too: the sender of an ntfy message is its topic, and that list is checked before any route. The route's `allowFrom` does not replace it. For ntfy the chat and the sender are both the topic. `target` takes exactly one of `pane` (a tmux pane id) or `session` (a Claude session id):

```json
{
  "notifications": {
    "enabled": true,
    "reply": {
      "enabled": true,
      "routes": [
        {
          "platform": "ntfy",
          "chat": "my-long-random-topic",
          "allowFrom": ["my-long-random-topic"],
          "activation": "always",
          "target": { "pane": "%3" }
        }
      ]
    }
  }
}
```

- `OMC_REPLY_DEBOUNCE_MS` sets the debounce of one sender's texts in one conversation. The default is 1500 ms.
- `OMC_REPLY_TEXT_FILE` is off by default; only the value `1` turns it on. With it on, a chat reply tied to a notified session with several lines or over `maxMessageLength` is saved to a file in `inbox/replies` of the project (or the global notify state folder), and the agent gets one line with the path instead of a cut text. A routed delivery (`notifications.reply.routes`) is budgeted at the route's `maxInjectChars` first (4000 by default), so an over-budget routed reply is cut there: an over-budget multi-line routed reply is saved cut to that limit and an over-budget one-line routed reply is not saved to a file. Files older than 7 days are removed when the next one is saved. Unset, `0` and any other value keep the old behaviour: the reply is typed as one line and cut at `maxMessageLength`.
- Telegram replies are typed only from the senders in `authorizedTelegramUserIds` or `OMC_REPLY_TELEGRAM_USER_IDS`. Ids may be
  numbers or strings. A private chat (the sender's id equals the chat id) needs no list. In a group an empty list rejects
  every sender, and the daemon logs a warning for each rejected group message. Send a message to the bot and read `from.id`
  in the update to learn your id.
- A reply is typed only into a pane whose agent still runs; a pane that shows its shell refuses it. A trust prompt, a choice dialog (`❯ 1. Yes`, `› 1. Yes`, `Esc to cancel`) or a
  startup status line refuses it. The exception is an ask-user-question dialog, which the reply answers. A refused reply
  is logged. A Telegram chat is told to send the reply again when the agent is idle. After an `unconfirmed` send, part
  of the reply may already be typed, so the chat is told to check the agent's panel first. Discord, Slack and Feishu chats are
  not told yet.

## Adapters

Listening for each adapter below needs the conditions in [Replies](#replies).

### ntfy

Switch: `OMC_NTFY=1`.

- `OMC_NTFY_TOPIC`: the topic. Required for sending and inbound.
- `OMC_NTFY_SERVER_URL`: default `https://ntfy.sh`.
- `OMC_NTFY_PUBLISH_TOPIC`: the topic to publish to. Default: `OMC_NTFY_TOPIC`.
- `OMC_NTFY_TOKEN`: a Bearer token, or `user:password` for Basic auth. Inbound does not start without it, because
  a public topic's name is its only secret.
- `OMC_NTFY_MARKDOWN=1`: send Markdown.

The sender identity is the topic. Allow-listing a topic trusts every publisher on it. Messages carrying the tag `omc`
are this adapter's own output and are not delivered.

ntfy does not pair senders: `omc notify pair approve ntfy` changes nothing, so a sender is listed by hand in `OMC_NTFY_ALLOWED_USERS`, as docs/HOOKS.md describes. A reply to a chat command goes only to the topic the command came from, and only when that topic is the publish topic.

### IRC

Switch: `OMC_IRC=1`.

- `OMC_IRC_SERVER`, `OMC_IRC_NICK`, `OMC_IRC_CHANNEL` (comma-separated): required.
- `OMC_IRC_PORT`: 1 to 65535. Without it, the port follows TLS.
- `OMC_IRC_TLS=0`: plain text. TLS is the default.
- `OMC_IRC_SERVER_PASSWORD`, `OMC_IRC_NICKSERV_PASSWORD`: optional.

Senders are the names in `OMC_IRC_ALLOWED_USERS`. When the server confirms the account-tag capability, a sender is the
NickServ account it reports, and a message without one is dropped. Without that capability a sender is its nick, which
anyone can take. NickServ enforcement must be on for every account in `OMC_IRC_ALLOWED_USERS`.

A send connects with the nick plus a suffix, so it does not clash with the inbound connection. IRC has no message ids,
so each received line gets its own id.

### Mattermost

Switch: `OMC_MATTERMOST=1`.

- `OMC_MATTERMOST_URL`, `OMC_MATTERMOST_TOKEN`: required.
- `OMC_MATTERMOST_CHANNEL`: the channel notifications are posted to. Required for sending.
- `OMC_MATTERMOST_CHANNEL_PROMPTS`: a JSON object of channel id to prompt. Invalid JSON stops the adapter.

Inbound needs a global WebSocket: Node 22, or Node 20.10+ with `--experimental-websocket`. Sending works without it.

A direct message is always accepted. A channel post is accepted when it mentions the bot or answers a notification this
adapter sent.

Limit: posts written while the WebSocket was down are not fetched after the reconnect. The adapter reconnects but does
not request the posts it missed.

### Matrix

Switch: `OMC_MATRIX=1`.

- `OMC_MATRIX_HOMESERVER_URL`, `OMC_MATRIX_TOKEN` (access token): required.
- `OMC_MATRIX_ROOM_ID`: the room notifications are posted to. Required for sending.
- `OMC_MATRIX_E2EE_MODE`: `off` (default), `optional` or `required`. Any other value is an error. This build has no
  end-to-end encryption library: `required` refuses to start, and `optional` runs unencrypted with a warning.

In rooms, a message is accepted when it mentions the bot. A reply to a notification OMC sent is accepted without a
mention. Direct messages are always accepted. A thumbs up or thumbs down on an approval notification is an approval
decision. The sync position is stored, so a restart resumes from it.

### Signal

Switch: `OMC_SIGNAL=1`. Requires a `signal-cli` daemon.

- `OMC_SIGNAL_ACCOUNT`: the linked number. Required.
- `OMC_SIGNAL_RECIPIENT`: the number notifications go to. Required for sending.
- `OMC_SIGNAL_BASE_URL`: default `http://127.0.0.1:8080`.
- `OMC_SIGNAL_SELF_CHAT=1`: note-to-self mode. Sending goes only to the linked account, and only notes to self are
  received.

Group messages are ignored. Outside self-chat mode, messages from the linked account are not received. A data message
without a `sourceNumber` is not delivered, because there is no number to answer.

The default port 8080 is also the default of the SMS webhook. If both run, set `OMC_SMS_WEBHOOK_PORT`.

### SimpleX

Switch: `OMC_SIMPLEX=1`. Requires a `simplex-chat` daemon started with `simplex-chat -p 5225`.

- `OMC_SIMPLEX_ALLOWED_USERS`: numeric contact ids. These are both the senders and the send targets. Sending fails
  without at least one numeric contact id. Add a contact id first, because the pairing code of an unknown sender cannot
  reach the owner until a contact exists.
- `OMC_SIMPLEX_GROUP_ALLOWED`: group ids, or `*` for any group. Groups are ignored when it is empty.
- `OMC_SIMPLEX_FILES_FOLDER`: the daemon's `--files-folder`. Received files are delivered only from inside it.

Requires Node 22+, or Node 20.10+ started with `--experimental-websocket` (for example through `NODE_OPTIONS`). Without
a WebSocket, sending fails with that message, and inbound logs one error and does not start.

A reply that quotes a notification goes to the session that sent it. The reply is recognized only for the first contact
of a multi-contact send.

Limit: a send opens its own connection to the daemon. Inbound events that arrive during a parallel send may be lost.

### SMS (Twilio)

Switch: `OMC_SMS=1`.

Sending uses the Twilio REST API. It needs all of:

- `OMC_SMS_ACCOUNT_SID`, `OMC_SMS_AUTH_TOKEN`
- `OMC_SMS_PHONE_NUMBER`: the sender, in E.164. It is also the echo filter.
- `OMC_SMS_HOME_CHANNEL`: the recipient, in E.164.

Inbound is a webhook at `/webhooks/twilio`:

- `OMC_SMS_WEBHOOK_URL`: the public URL that Twilio calls. The request signature is checked against it.
- `OMC_SMS_WEBHOOK_HOST`: default `127.0.0.1`.
- `OMC_SMS_WEBHOOK_PORT`: default `8080`.
- `OMC_SMS_INSECURE_NO_SIGNATURE=true`: skips the signature check. Only the exact value `true` counts. For local
  development only. It is refused unless the webhook host is loopback.

The webhook does not start without `OMC_SMS_PHONE_NUMBER`, or with an invalid port.

### LINE

Switch: `OMC_LINE=1`.

- `OMC_LINE_CHANNEL_ACCESS_TOKEN`: required to send.
- `OMC_LINE_CHANNEL_SECRET`: required to listen. The `X-Line-Signature` header is checked as the base64 HMAC-SHA256 of
  the body.
- `OMC_LINE_HOME_CHANNEL`: the push target for notifications that answer no waiting message.
- `OMC_LINE_ALLOWED_GROUPS`: group and room ids. Groups and rooms are accepted only from this list.
- `OMC_LINE_SLOW_RESPONSE_THRESHOLD`: seconds before the "Get answer" button appears. Default 45. `0` disables the
  button.

The webhook is `POST /line/webhook` on `127.0.0.1:8646`.

Senders pass the sender gate. In groups and rooms, the group must also be in `OMC_LINE_ALLOWED_GROUPS`.

A message is answered with its reply token, which is single-use and lasts about a minute. A slow answer shows the
button. Tapping it delivers the answer with the token of the postback. The Push API is the fallback when no token can be
used. A reply to an unknown or expired message gets a fixed expiry text.

A reply is sent only for a message that the session accepts.

### Google Chat

Switch: `OMC_GOOGLE_CHAT=1`. All three of these are required and checked for format:

- `OMC_GOOGLE_CHAT_SERVICE_ACCOUNT_FILE`: the path to the service account key JSON.
- `OMC_GOOGLE_CHAT_SUBSCRIPTION`: `projects/<project>/subscriptions/<name>`, a Pub/Sub pull subscription for Chat events.
- `OMC_GOOGLE_CHAT_SPACE`: `spaces/<id>`. Notifications and pairing codes are posted here.

Senders are identified by email. Every received Pub/Sub message is acknowledged, including the ones the sender gate
drops.

A reply in the thread of a notification goes to the session of that notification. A message that starts its own
thread is not matched to a session.

Limits: each post holds at most 4000 characters, so a long notification is posted as several messages. The thread
is recognized only under the last part of such a notification.

### Raft

Switch: `OMC_RAFT=1`.

- `OMC_RAFT_PROFILE`: the agent profile slug. Required. The adapter does not start without it.
- `OMC_RAFT_ALLOWED_USERS=raft-bridge`: wakes arrive as the sender `raft-bridge`, which the sender gate refuses by
  default.

A wake reaches a pane only through a reply route for platform `raft`, chat `wake` and `allowFrom` `raft-bridge`, and
only when the reply listener runs with `OMC_REPLY_ROUTES=1`.

### Buzz

[Buzz](https://github.com/block/buzz) is a self-hostable workspace on Nostr. OMC talks to it through the `buzz` CLI,
which must be on `PATH`. Build it from the Buzz repository (`cargo build --release -p buzz-cli`).

Setup:

1. Use a dedicated Nostr keypair for OMC and make it a member of the relay and of the channels it should use.
2. Set the switch and the settings:

```bash
export OMC_BUZZ=1
export OMC_BUZZ_RELAY_URL="https://community.example.com"
export OMC_BUZZ_PRIVATE_KEY="..."        # hex; passed only to the buzz CLI process
export OMC_BUZZ_HOME_CHANNEL="<channel-uuid>"   # notifications and pairing codes are posted here
export OMC_BUZZ_CHANNELS="<uuid>,<uuid>"        # optional: more channels to watch
export OMC_BUZZ_ALLOWED_USERS="<64-char lowercase hex pubkey>"  # senders allowed to write
```

Behaviour:

- Notifications are posted to `OMC_BUZZ_HOME_CHANNEL`. A notification sent with a reply anchor (the id of an inbound
  message) is posted under that message's thread root.
- Inbound messages are polled every 4 seconds with `buzz messages get`. Messages from the identity itself are ignored.
  The identity is read with `buzz users get`.
- In channels, only messages that p-tag the identity are delivered, plus replies to messages OMC posted. Direct
  messages are always delivered.
- A channel met for the first time is polled from the daemon's start. Each channel's read position (its cursor and the
  events read in the 60 second overlap before it) is kept in `buzz-state.json`. After a restart, the first poll of a
  channel asks from its stored cursor minus 60 seconds: messages sent while the daemon was down are delivered, and events
  already read are not. That poll asks for up to 500 events. A refused poll is repeated on the next sweep with the same limit; after three
  refusals in a row, the channel is polled with 50 events, with a WARN, until a poll succeeds. A poll that returns 50
  events or more logs a WARN, because the rest of the backlog may not be fetched. Later polls ask from the channel's last event, with the same 60 second overlap, and never
  from before the daemon's start. The adapter does not check timestamps itself, so a CLI that ignores `--since` also
  returns older messages.
- A message is delivered once, by event id.
- `OMC_BUZZ_ALLOWED_USERS` holds hex pubkeys, compared as written. Use lowercase hex. An npub entry never matches a
  sender.
- The private key is passed only to the `buzz` child process. It is redacted from error output.

#### Relay bridge with buzz-acp

`buzz-acp` is a separate program. It can run an ACP agent over stdio for a Buzz channel. The `BUZZ_*` variables below
are read by `buzz-acp`, not by OMC. OMC's ACP agent is started through its `omc-acp` bin:

```bash
export BUZZ_RELAY_URL="wss://community.example.com"
export BUZZ_PRIVATE_KEY="..."
export BUZZ_ACP_AGENT_COMMAND="omc-acp"
export OMC_ACP_AGENT=1

buzz-acp
```

`OMC_ACP_AGENT=1` must be in the environment of the agent process. Without it, `omc-acp` exits (see `docs/ACP.md`).
Leave `BUZZ_ACP_AGENT_ARGS` unset. Headless bridges answer ACP permission requests themselves, so set
`BUZZ_ACP_AGENT_OWNER` to restrict who can prompt the agent, and run the bridge under a dedicated operating-system
account.

### DingTalk

Switch: `OMC_DINGTALK=1`.

- `OMC_DINGTALK_CLIENT_ID` (AppKey), `OMC_DINGTALK_CLIENT_SECRET` (AppSecret): required.
- `OMC_DINGTALK_ALLOWED_USERS`: staffIds. Inbound warns when it is empty: a pairing code then goes to the latest
  conversation of an allowed sender, so list the owner's staffId.

Sending needs a live `sessionWebhook` from an allowed sender, which exists only after that sender has messaged the
robot. Inbound runs over a stream connection and needs a WebSocket implementation in the Node runtime.

### WeCom

Switch: `OMC_WECOM=1`.

Sending needs:

- `OMC_WECOM_CORP_ID`, `OMC_WECOM_AGENT_ID`, `OMC_WECOM_SECRET`
- `OMC_WECOM_ALLOWED_USERS`: the recipients. Sending fails without one.

The callback (inbound) needs `OMC_WECOM_TOKEN`, `OMC_WECOM_ENCODING_AES_KEY` and `OMC_WECOM_PORT`. Without them the
callback does not start. `OMC_WECOM_HOST` defaults to `127.0.0.1`.

### WeChat

Switch: `OMC_WEIXIN=1`.

- `OMC_WEIXIN_TOKEN`: the bot token. Required.
- `OMC_WEIXIN_BASE_URL`: default `https://ilinkai.weixin.qq.com`.
- `OMC_WEIXIN_ALLOWED_USERS`: the notification recipients, and the sender allow list. Sending fails without a recipient.
  Set one first, because the pairing code of an unknown sender cannot reach the owner until a recipient exists.

Inbound is a long-poll loop.

## Relay

**What it does:** sends notifications through a relay connector. The connector runs on the machine that holds the platform tokens, so this machine never sees them. Replies come back through the same connector (see Limits).

**Where it works:** the plugin. The standalone install was not checked for relay. The `omc` command is needed on both machines: install it with `npm i -g oh-my-claude-sisyphus@latest`. The plugin alone does not give you `omc`.

**Two machines or one?** The steps below work either way.

- **Same machine** (the connector and this session run on one computer): use `http://127.0.0.1:25295` as the connector address. Plain http is accepted only for `127.0.0.1` or `[::1]`.
- **Different machines**: the connector address must be `https://…`. Put the connector behind https first.

Steps 1 to 4 run on the machine that holds the platform tokens (the connector). Steps 5 to 8 run on the machine where Claude Code runs (the agent). Steps 9 and 10 check it.

### Connector machine

1. Make a file `~/relay-connector.json` with one block per platform you use. Each block must have `enabled: true`, otherwise the connector does not send to that platform or read its replies:

   ```json
   {
     "telegram": { "enabled": true, "botToken": "<bot token>", "chatId": "<chat id>" }
   }
   ```

   Other blocks: `discord-bot` needs `enabled`, `botToken` and `channelId`. `slack-bot` needs `enabled`, `botToken` and `channelId`; for replies from Slack it also needs `appToken`, and the connector needs Node 22 or later.

2. Make the file readable by you only: `chmod 600 ~/relay-connector.json`. On Linux and macOS the connector refuses to start if anyone else can read the file.
3. Make a one-time token, put it in a variable and print it. Copy the printed value now: step 4 takes over this terminal, and step 5 needs the value.

   ```bash
   export RELAY_ENROLL_TOKEN="$(openssl rand -hex 24)"
   echo "$RELAY_ENROLL_TOKEN"
   ```

4. Start the connector. It keeps this terminal busy, so leave it running:

   ```bash
   omc relay connector serve --config ~/relay-connector.json --enroll-token-env RELAY_ENROLL_TOKEN
   ```

   It listens on `127.0.0.1:25295`. To change that, add `--host` and `--port`. For an `http://[::1]` address (step 6), add `--host ::1`. Its secret is the file `connector-secret.json` in its state directory: `~/.local/state/omc/relay-connector/` on Linux (under `$XDG_STATE_HOME` when that is set), `~/.omc/state/relay-connector/` on macOS and Windows, or `$OMC_HOME/state/relay-connector/` when `OMC_HOME` is set. The connector refuses to start without a stored secret unless the variable from step 3 is set.

### Agent machine

5. Run step 6 in a second terminal on this machine. Set the same token there first, with the value that step 3 printed. Do not generate a new one:

   ```bash
   export RELAY_ENROLL_TOKEN="<the same token as in step 3>"
   ```

6. Enroll this machine once. Use the connector address from the choice above:

   ```bash
   omc relay enroll --url http://127.0.0.1:25295 --token "$RELAY_ENROLL_TOKEN"
   ```

   For a different machine, use `https://…` instead. The output says `relay enroll: the secret is stored in the 0600 relay secret file` on success. A second enrollment is refused with "refused by the connector (HTTP 403)", because the connector already holds its secret. The same HTTP 403 appears on a first enrollment when the token differs from the one in the connector's terminal. To enroll again, stop the connector, delete `connector-secret.json` in its state directory, and start step 4 again.

7. Add the `notifications` block to `.omc-config.json`. Its location is `~/.claude/.omc-config.json`, or `$CLAUDE_CONFIG_DIR/.omc-config.json` when that variable is set. Both `enabled` and the `url` are required. `enabled` must be `true` or `false`; a `notifications` block without it turns all notifications off, not only the relay:

   ```json
   {
     "notifications": {
       "enabled": true,
       "adapters": {
         "relay": { "url": "http://127.0.0.1:25295", "platform": "telegram" }
       }
     }
   }
   ```

   `platform` is `telegram` (the default), `discord` or `slack`. It must be the platform whose block you wrote in step 1. Without it the agent sends to `telegram`, and a connector without a Telegram block answers "platform telegram is not configured on this connector". For a different machine, replace the `url` with the `https://…` address.

8. Set `OMC_RELAY=1` in the environment of the Claude Code session. Without it the relay adapter is not used (`OMC_RELAY=1` is required even when everything else is set).

### Check it

9. Test one send from the agent machine:

   ```bash
   OMC_RELAY=1 OMC_NOTIFY_SEND=1 omc notify send --to relay "test"
   ```

   On success it prints `relay: sent` and exits with 0. On failure it prints `relay: <cause>` and exits with 1. The causes you will see:

   - `relay is not enrolled: run omc relay enroll`: step 6 was not done on this machine.
   - `adapters.relay.url is not set`: the block from step 7 is missing, is not valid JSON, or has no `url`.
   - `No notification config: set the notifications block …` (exit 2): `enabled` in the block is not `true`/`false`.
   - `relay send failed: TypeError: fetch failed`: the connector is not running, or the `url` is wrong.
   - `relay send failed: HTTP 400: platform … is not configured on this connector`: the `platform` in step 7 has no block in step 1.
   - `relay send failed: HTTP 502: HTTP 401` (or another code from the platform): the platform rejected the token or the chat id in step 1.
   - Behind an https proxy, a stopped connector shows the proxy's status instead, for example `relay send failed: HTTP 502` with nothing after it.

   Hooks that send notifications print nothing when a send fails, so use this command to find the cause. `omc relay status` shows only the queue counts and does not check the connector.

10. Check the queue: `omc relay status` prints the counts (queued, corrupt, expired). Nothing is queued unless `OMC_NOTIFY_OUTBOX=1` is set; the rules are in [Outbox](#outbox). A send with a missing `url` or without enrollment is not queued. An HTTP 400 answer (the connector refused the send) is not queued either, and sending it again gets the same answer.

### Limits

- A reply also needs its sender in `OMC_RELAY_ALLOWED_USERS` (the sender id on the connector's platform) or an approved pairing, a session in tmux or Herdr, and `OMC_REPLY_ENABLED` not set to `false`.
- The connector sends to its own chat only. A `target` in the agent's config that is not the connector's configured chat is refused.

## Outbox

With `OMC_NOTIFY_OUTBOX=1`, a notice that cannot be sent now is kept and sent again later. Without it nothing is queued: a failed send is reported as failed, as before. Entries are files in the `notify-outbox` folder of the OMC state folder; chat entries are in its `chat/` folder.

**What is queued**

- Chat messages to Telegram, Discord (link or bot) and Slack (link or bot) when the platform answers with a failure that may be repeated: a rate limit (HTTP 429 or Slack `ratelimited`), an outage (503, Slack `service_unavailable`), a timeout or 5xx answer, a lost connection, or a refused key (HTTP 401, Slack `invalid_auth`, `token_revoked`, `account_inactive`). Parts that were not sent are kept.
- Text blocks of the channel stream (`OMC_CHANNEL_STREAM`) to Telegram, Discord and Slack. A part the chat refused in a way that may be repeated is kept with the parts after it, and waits the wait the chat gave. After an unknown outcome only the parts after the uncertain one are kept, and they are sent at once. A block that goes out while a queued reply to the same chat is waiting is queued whole, behind that reply. With the queue on, a session that turns off the record during a send has the rest of its block dropped, not queued. After the daemon starts, a turn that ended in the last hour is answered too, once: an end row only with `OMC_NOTIFY_OUTBOX=1`, an error row with or without it when it came after the stream started. A turn already answered is not sent again. When a later hook keeps the turn going (another hook blocked Stop), the turn's next end row is answered once, with the text written after the earlier answer, with or without `OMC_NOTIFY_OUTBOX`. When agents still running in the background use tools after the answer, the chat shows that work as the turn going on: the progress draft and the typing action come back until the next end row.
- Session-end messages to these chat platforms are queued at once, whether or not the send would fail. The hook does not wait for the network; the queue sends them. A platform the queue does not take is sent directly, as before.
- Webhook deliveries that fail with a network error, HTTP 401, 403, 408, 429 or 5xx. A webhook with custom headers (they may hold credentials) or with `retry: false` is not queued.
- Relay messages the connector did not accept, except HTTP 400, which is the connector refusing the send.

**What is not queued**

- Feishu, ntfy, IRC, Mattermost, Matrix and the other adapters. Their failures are reported as before.
- Other chat answers that a repeat cannot fix, such as HTTP 400, 403 or 404.

**When a queued chat message is sent again**

A background worker sends the due messages, holding one lock per chat target. Each notification starts it when the queue is not empty, so messages left from before a restart are sent too.

- A repeatable failure (rate limit, outage, lost connection): after 5 s, 15 s, 1 min, 5 min and 15 min, then every 30 min. A longer wait given by the platform (`Retry-After`) is used instead, at most one hour.
- An unknown outcome (timeout, 5xx, connection lost after sending): the part is tried again after 15 s, 1 min, 5 min and 15 min. The fifth try with an unknown outcome drops the part, so the chat does not get it repeatedly.
- A refused key: not repeated with that key. The message waits until the chat has a new key in the configuration. The queue keeps only a hash of the refused key.
- A message older than 24 hours is moved to `expired/` without its text, and that copy is removed after seven days.
- The queue holds at most 200 messages. When it is full, a message is sent directly, as before.

**When a queued webhook or relay delivery is sent again**

There is no timer and no backoff. A drain (a detached process) sends every queued delivery once, and a delivery it does not get through stays queued. A drain starts when a delivery is queued, after a successful webhook send (at most one a minute, while the queue is not empty), and with `omc relay flush`.

- A 2xx answer removes the delivery. A 400, 413 or 422 answer moves it to `corrupt/`, and it is not sent again.
- A delivery older than seven days is moved to `expired/` without a request.
- Every attempt carries the same `X-Request-ID`, so a receiver can drop a repeat.
- `omc relay flush` also sends the chat queue once.

**What the commands report**

With `OMC_NOTIFY_OUTBOX=1`, `omc notify send` queues a failed send by the rules above: a chat send goes to the chat queue, and a webhook or relay send is queued by its own adapter.

A message counts as accepted only when the queue sends it again by itself, with no new command. That is a chat message (Telegram, Discord or Slack, link or bot) that the queue took and whose key was not refused. Three cases are not accepted, and the command reports them as failed:

- A webhook or relay entry. The queue has no timer for these: the entry is sent only at the next notice or `omc relay flush`.
- A chat entry with a refused key. It waits for a new key in the configuration.
- Any other failed send, which was not queued.

A queued entry that is not accepted stays in the queue, so a later try can still send it. The command reports it as failed all the same.

- `omc notify send` prints `<platform>: queued for retry` on stdout for an accepted chat message, and exits 0 only when every platform sent or was accepted. Any other platform makes it exit 1. `--quiet` prints no text line.
- `--json` gives an accepted chat message `"success": false` with `"queued": true`. The exit code follows the same rule.

`omc cron` counts a job's notify delivery as done only when every platform sent it or the queue accepted it. Otherwise the job saves its output, exits 1 and prints `cron <job>: not delivered to <platforms>; output saved to <file>`. A run is not retried, so platforms that did confirm are not sent again.

`omc escalate` says `Queued for retry on <platforms>.` for an accepted chat message. If a platform sent it directly, the line says `Sent to <platforms>.` and names only the platforms that sent. Any other failure is named as `Not sent: <platform> (<error>).`, also when another platform is queued.

**Off the record and stored data**

- `OMC_NOTIFY=0` and an off-record session send nothing, so nothing is queued for them. A queued message whose session goes off the record before it is due is removed unsent.
- Chat entries hold the masked text and the chat target, never the bot token or the webhook URL; the send reads the chat's current configuration. Webhook and relay entries hold the URL and the masked body. Secrets are read when sending, not stored.

**Question notices**

The question notice for `AskUserQuestion` is sent by a detached child process. The `PreToolUse` hook waits at most 500 ms for the child to take the message, never for the network, whether or not `OMC_NOTIFY_OUTBOX` is set. If the send then fails with the switch on, the rules above apply.

With `OMC_NOTIFY_OUTBOX=1` the open question is recorded under its session, and its chat messages get a note when the question is settled. The note is added below the question text after a blank line:

| Settled by | Note |
|------------|------|
| the answer to the `AskUserQuestion` (`post-tool-verifier.mjs`) | `✅ Answered. No reply is needed.` |
| a failed `AskUserQuestion` call (`post-tool-use-failure.mjs`), an interrupt (`pending-ask.mjs`), or the end of the session | `Closed. No reply is needed.` |

- Telegram edits carry no formatting, so `**` and backticks are removed from the question text first. A text longer than the platform's limit is cut before the note, so the note always stays.
- An edit that fails is tried three times, two and five seconds apart. A message that still fails is logged as one line without its text.
- The edits run in a detached child process, so no hook and no session end waits for the chat. A record older than a day is removed when the next question is sent.
- A new prompt of the session removes the `session-idle` notices the session still has queued, and nothing else (`keyword-detector.mjs`). A queued notice whose lock is held is skipped at once and stays queued. A lock left behind by a dead process is not taken over, so that notice stays queued too.

Without `OMC_NOTIFY_OUTBOX=1` nothing is recorded and no note is added: the question stays as it was sent.

## Other adapters

Each of these is off unless its switch is `1`. Settings are read from the environment. Each section names the variables, what they do, and where the adapter sends and receives. Listening needs the conditions in [Replies](#replies).

### Nextcloud Talk

Switch: `OMC_NEXTCLOUD_TALK=1`.

- Sending needs `OMC_NEXTCLOUD_TALK_BASE_URL`, `OMC_NEXTCLOUD_TALK_ROOM` and `OMC_NEXTCLOUD_TALK_SECRET`. The message goes to the Talk bot message endpoint of the base URL for that room. The request is signed with the secret: HMAC-SHA256 over a random header and the message text.
- Listening needs `OMC_NEXTCLOUD_TALK_SECRET`. The bot webhook posts to `/nextcloud-talk-webhook` on `OMC_NEXTCLOUD_TALK_HOST`:`OMC_NEXTCLOUD_TALK_PORT` (default 127.0.0.1:8647). A request is accepted only when `X-Nextcloud-Talk-Signature` is the HMAC-SHA256 of the random header followed by the body, keyed with the secret.

### Synology Chat

Switch: `OMC_SYNOLOGY_CHAT=1`.

- Sending needs `OMC_SYNOLOGY_CHAT_WEBHOOK_URL`, which must be https. The adapter posts a form field `payload` holding JSON with `text` to that URL. The URL is the only credential it sends.
- Listening needs `OMC_SYNOLOGY_CHAT_TOKEN`. An outgoing webhook posts to `/synology-chat-webhook` on `OMC_SYNOLOGY_CHAT_HOST`:`OMC_SYNOLOGY_CHAT_PORT` (default 127.0.0.1:8648). A request is accepted only when its form field `token` equals the token.

### Zalo Bot

Switch: `OMC_ZALO_BOT=1`.

- Sending needs `OMC_ZALO_BOT_TOKEN` and `OMC_ZALO_BOT_HOME_CHANNEL` (the chat id). The text goes to `sendMessage` of the Zalo Bot API at `https://bot-api.zaloplatforms.com`. The token is part of the request path and is never logged.
- Listening needs `OMC_ZALO_BOT_SECRET`. The webhook is `/zalo-bot-webhook` on `OMC_ZALO_BOT_HOST`:`OMC_ZALO_BOT_PORT` (default 127.0.0.1:8649). A request is accepted only when its `X-Bot-Api-Secret-Token` header equals the secret. Text messages (`message.text.received`) are read.

### Teams

Switch: `OMC_TEAMS=1`.

- Login: `OMC_TEAMS_APP_ID`, `OMC_TEAMS_APP_PASSWORD` and `OMC_TEAMS_TENANT_ID`. The adapter requests a Bot Framework token from `login.microsoftonline.com` for the tenant (client credentials, scope `https://api.botframework.com/.default`).
- Sending needs those three and `OMC_TEAMS_HOME_CHANNEL` (a conversation id). The text is posted as an activity to the conversation's service URL. The service URL comes from a stored conversation reference, which exists only after a message from that conversation has reached the listener; until then a send fails with "a message from the conversation is needed first". An approval request is sent as an Adaptive Card.
- Listening needs the three login variables and the conditions in [Replies](#replies). Bot Framework posts activities to `/api/messages` on `OMC_TEAMS_HOST`:`OMC_TEAMS_PORT` (default 127.0.0.1:8650). An activity is accepted only with a token for `OMC_TEAMS_APP_ID` whose service URL claim matches the activity. `GET /health` answers `ok`.
- `OMC_TEAMS_REQUIRE_MENTION` (default 1; `0` or `false` turns it off): in a group a message counts only when it mentions the bot.
- Pairing: the code for an unknown sender goes to `OMC_TEAMS_HOME_CHANNEL`, not to the sender; without that variable no code is sent. The code can reach that conversation only after a message from it has passed the sender gate, from an allowed sender or not, because the listener stores the conversation's reference then. In a group chat or channel the message must mention the bot unless `OMC_TEAMS_REQUIRE_MENTION` is off; a message without a mention never reaches the gate. Until the reference exists the send fails and the log says so, and the sender's next message can start pairing again.

### ClickClack

Switch: `OMC_CLICKCLACK=1`.

- Sending needs `OMC_CLICKCLACK_URL`, `OMC_CLICKCLACK_TOKEN` and `OMC_CLICKCLACK_HOME_CHANNEL`. The text is posted as Markdown to `<URL>/api/channels/<channel>/messages`, with the token as a Bearer token.
- Listening needs `OMC_CLICKCLACK_URL`, `OMC_CLICKCLACK_TOKEN` and `OMC_CLICKCLACK_WORKSPACE`. It opens `/api/realtime/ws` for the workspace with the token in the `Authorization` header (`wss` for an https URL). `message.created` and `thread.reply_created` events are read. The bot's own messages are dropped when `OMC_CLICKCLACK_BOT_USER_ID` (optional) names it.
- Pairing: an unknown sender's message starts pairing only when `OMC_CLICKCLACK_BOT_USER_ID` is set, because without it the bot cannot tell its own messages from a stranger's. With it set, the code is posted to `OMC_CLICKCLACK_HOME_CHANNEL` whatever channel or direct conversation the message came from, so that variable must be set too. Whether the socket replays messages sent while it was closed was not checked; a replayed message from an unknown sender would start pairing as well, limited to one code per sender per hour.

### Twitch

Switch: `OMC_TWITCH=1`.

- Sending and listening both need `OMC_TWITCH_TOKEN` (the OAuth token, with or without the `oauth:` prefix), `OMC_TWITCH_NICK` (the bot's login) and `OMC_TWITCH_CHANNEL` (with or without `#`).
- Sending opens a short IRC-over-TLS session to `OMC_TWITCH_HOST` (default `irc.chat.twitch.tv`) on `OMC_TWITCH_PORT` (default 6697). It logs in, joins the channel, waits for its own JOIN, posts the text as PRIVMSG lines, and quits. The session is bounded by 10 seconds.
- Listening keeps the connection open and reads the channel's PRIVMSG lines. The sender id is the login in lower case.
- Pairing is off (`allowsPairing: false`). Notifications go to the public chat that every viewer reads, so a pairing code posted there would be seen by all of them. A chat message from a sender outside the allow list is dropped without a reply.

### QQ Bot

Switch: `OMC_QQBOT=1`.

- Login: `OMC_QQBOT_APP_ID` and `OMC_QQBOT_CLIENT_SECRET`. An access token is requested from `OMC_QQBOT_TOKEN_URL` (default `https://bots.qq.com/app/getAppAccessToken`).
- Sending also needs `OMC_QQBOT_HOME_CHANNEL`, either `c2c:<openid>` or `group:<openid>`. The text goes to `OMC_QQBOT_API_BASE` (default `https://api.sgroup.qq.com`) at `/v2/users/<openid>/messages` or `/v2/groups/<openid>/messages`.
- Listening needs the app id and client secret. It reads the gateway URL from `<API_BASE>/gateway/bot`, identifies with the token and the C2C and group @-message intents, and hands messages to the sender gate.

### Nostr

Switch: `OMC_NOSTR=1`.

- `OMC_NOSTR_PRIVATE_KEY`: the bot's 32-byte secret key as 64 hex characters (an `nsec` value is not accepted). It signs events and decrypts messages. Needed to send and to listen.
- `OMC_NOSTR_RELAYS`: comma-separated `ws://` or `wss://` URLs. Needed to send and to listen.
- `OMC_NOSTR_HOME_CHANNEL`: the recipient's x-only public key as 64 hex characters (an `npub` value is not accepted). Needed to send.
- Sending publishes an encrypted direct message (NIP-04, kind 4) to every relay. The send succeeds when one relay answers OK.
- Listening subscribes to kind-4 events tagged with the bot's public key on each relay. An event is handled only when its id and signature check out, its sender key is allowed, and it decrypts.

### Tlon

Switch: `OMC_TLON=1`.

- `OMC_TLON_URL` (the ship's base URL; `https` or `http`. OMC does not check that an `http` address is on the local network), `OMC_TLON_SHIP` (the bot's own ship, for example `~zod`) and `OMC_TLON_CODE` (the ship's `+code`, used to log in). Listening needs these three.
- Sending also needs `OMC_TLON_TARGET`, the ship whose direct messages carry the notifications. Each send logs in, pokes one direct message, waits for the ship's confirmation on the event stream, and deletes its channel. The exchange is bounded by 10 seconds.
- Listening reads direct messages from the chat firehose (app chat, path `/v3`). Group chat is not read.

## Limits

- SimpleX needs Node 22, or Node 20.10+ with `--experimental-websocket`. Inbound events that arrive during a parallel
  send may be lost.
- Mattermost does not fetch posts from the time the connection was lost.
- Google Chat recognizes a thread only under the last part of a long notification.

## WhatsApp (Baileys)

[Baileys](https://github.com/WhiskeySockets/Baileys) is an unofficial multi-device WhatsApp client. It is an optional
dependency, off unless `OMC_WHATSAPP=1`. WhatsApp can restrict accounts that automate it; use a dedicated number.

Setup:

```bash
export OMC_WHATSAPP=1
export OMC_WHATSAPP_AUTH_DIR="/path/to/auth"           # optional: default is the OMC state directory
export OMC_WHATSAPP_HOME_CHANNEL="15551234567@s.whatsapp.net"  # a JID or a group JID; needed to send
```

Behaviour:

- Pairing: when the session has no credentials, Baileys reports a pairing code. OMC draws it as a QR code of text blocks
  in `pairing-qr.txt` in the auth directory (file mode 0600; the directory is created with 0700 and an existing one keeps
  its mode) and logs the path, never the code. Print the file in a terminal and scan it in WhatsApp under Linked devices.
  The file is removed when the connection opens or closes. WhatsApp closes the connection after a scan; OMC opens the next
  one at once (see Reconnects).
  Baileys' terminal QR output is no longer used.
- Inbound: text messages from one-to-one chats go to the listener (phone-number, privacy-identifier and hosted addresses).
  Only one-to-one chats are received: group, status, broadcast and newsletter messages are dropped, so a group set as the
  home channel gets notifications but its replies are not received. The listener's sender gate and pairing decide who gets
  an answer, as for the other chat adapters.
- Reconnects: a connection that closes reconnects after a pause that starts at one second and doubles up to one minute.
  The pause starts again at one second only after a connection that stayed open for a minute, so a second listener on the
  same session (status 440) does not reconnect every few seconds. A restart request (status 515) reconnects at once when it
  is the first in a row or follows a connection that stayed open for a minute; a further 515 waits the pause. A logout (status 401), a
  forbidden (403) or a multidevice mismatch (411) is not retried; the log says so. To pair again, delete the session files
  in the auth directory and restart the reply listener.
- Limit of sending: a send opens a second connection on the same auth directory. WhatsApp allows one connection per
  session. Baileys (7.0.0-rc14 source) maps the resulting stream conflict to status 440, so the listener closes and
  reconnects after its pause, and that reconnect can replace the send connection if it is still open. Inbound is down
  during that pause; whether messages sent in that window arrive after reconnect was not checked. Neither was the conflict
  on a live account. OMC has no IPC between sends and the
  listener, so sends and inbound share one session without coordination. Repeated sends do not stop the listener: each reconnect waits longer, up to one minute, and one WARN in the log says another client may use the session.

## Zalo personal (zca-js)

[zca-js](https://www.npmjs.com/package/zca-js) (pinned at 2.2.0) is an unofficial client for the personal Zalo API. It is an
optional dependency, off unless `OMC_ZALO_PERSONAL=1`. It is not an official Zalo API: Zalo can restrict an account that
automates it, so use a dedicated account.

Setup:

```bash
export OMC_ZALO_PERSONAL=1
export OMC_ZALO_PERSONAL_AUTH_DIR="/path/to/auth"      # optional: default is the OMC state directory (notify/zalo-personal)
export OMC_ZALO_PERSONAL_HOME_CHANNEL="<thread id>"    # the thread that notifications go to; needed to send
export OMC_ZALO_PERSONAL_HOME_TYPE="user"              # "user" or "group", any case; any other value means "user"
export OMC_ZALO_PERSONAL_ALLOWED_USERS="<user id>"     # senders allowed to get an answer
```

Behaviour:

- Pairing: without `credentials.json` in the auth directory, the listener pairs when it starts the adapter. The QR code is
  written to `pairing-qr.png` in the auth directory (file mode 0600; the directory is created with 0700) and the log names
  the path, never the code. Scan the code with the Zalo app. An expired code is replaced by a new one in the same file.
  A scan declined in the app stops the pairing, and the log says so. The file is removed when pairing ends.
- After pairing, the login credentials (`imei`, `cookie` and `userAgent`) are written to `credentials.json` (mode 0600).
  Later starts log in from that file without a scan. Sending is refused until the file exists.
- Inbound: text messages from user and group threads go to the listener. Messages sent by the account itself and
  non-text content are dropped.
- Listening needs the conditions in [Replies](#replies).
- Outbound: text to `OMC_ZALO_PERSONAL_HOME_CHANNEL`, in the thread type set by `OMC_ZALO_PERSONAL_HOME_TYPE`.

Who can answer:

- The sender is the Zalo user id of the message (`uidFrom`). `senderAllowed` in `platforms/inbound.ts` lets a sender
  through only when it is listed in `OMC_ZALO_PERSONAL_ALLOWED_USERS` or in `allow-zalo-personal.json`. Any other sender
  is dropped, and a pairing code for that sender is sent to `OMC_ZALO_PERSONAL_HOME_CHANNEL`.
- Approve a code with `omc notify pair approve zalo-personal <code>`. The code is sent through the stored session, so the
  account must be paired before an unknown sender can get one.
