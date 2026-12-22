# Chat notification adapters

Chat platforms are adapters under `src/notifications/platforms/`. Each one is off unless its switch is set to `1`:
`OMC_<ID>=1`, with dashes in the id read as underscores.

## Buzz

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
- In channels, only messages that p-tag the identity are delivered, plus replies to messages OMC posted. Direct
  messages are always delivered.
- A message is delivered once, by event id. The adapter asks the CLI for messages since its start (`--since`) and does not
  filter them again, so a CLI that ignores `--since` also returns older messages.
- `OMC_BUZZ_ALLOWED_USERS` holds hex pubkeys only. An npub entry never matches a sender.
- The private key never appears in command arguments or logs.

### Relay bridge with buzz-acp

`buzz-acp` can also run an ACP agent over stdio for a Buzz channel. Use OMC's ACP agent as that agent:

```bash
export BUZZ_RELAY_URL="wss://community.example.com"
export BUZZ_PRIVATE_KEY="..."
export BUZZ_ACP_AGENT_COMMAND="omc-acp"
export OMC_ACP_AGENT=1

buzz-acp
```

`omc-acp` takes no arguments, so leave `BUZZ_ACP_AGENT_ARGS` unset. `OMC_ACP_AGENT=1` must be in the environment of the
agent process; without it `omc-acp` exits. Headless bridges answer ACP permission requests themselves, so set
`BUZZ_ACP_AGENT_OWNER` to restrict who can prompt the agent, and run the bridge under a dedicated operating-system
account. See `docs/ACP.md` for the agent itself.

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

- Pairing: when the session has no credentials, Baileys reports a pairing code. OMC writes it as text to `qr.txt` in
  the auth directory (file mode 0600; the directory is created with 0700 and an existing one keeps its mode) and logs
  the path, never the code. The file is removed when the connection opens. The code is text, not an image: render it
  with a QR tool, for example `qrencode -t ANSIUTF8 < qr.txt`, and scan it in WhatsApp under Linked devices.
  Baileys' terminal QR output is no longer used.
- Inbound: text messages from one-to-one chats go to the listener (phone-number, privacy-identifier and hosted addresses).
  Only one-to-one chats are received: group, status, broadcast and newsletter messages are dropped, so a group set as the
  home channel gets notifications but its replies are not received. The listener's sender gate and pairing decide who gets
  an answer, as for the other chat adapters.
- Reconnects: a connection that closes for any reason other than a logout reconnects after a pause that starts at one
  second and doubles up to one minute. A logout (status 401) is not retried; the log says so. To pair again, delete the
  session files in the auth directory and restart OMC.
- Limit of sending: a send opens a second connection on the same auth directory. WhatsApp allows one connection per
  session. Baileys (7.0.0-rc14 source) maps the resulting stream conflict to status 440, so the listener closes and
  reconnects after its pause, and that reconnect can replace the send connection if it is still open. Inbound is down
  during that pause; whether messages sent in that window arrive after reconnect was not checked. Neither was the conflict
  on a live account. OMC has no IPC between sends and the
  listener, so sends and inbound share one session without coordination.
