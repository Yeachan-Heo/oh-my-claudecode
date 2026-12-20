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
