<!-- Adapted from hermes-agent skills/email/himalaya/SKILL.md (MIT). -->

# himalaya commands for the agent mailbox

`himalaya` is a terminal email client that uses IMAP to read and SMTP to send. The `email` channel source and the reply path call only the commands below, with himalaya 3.0.0 or a later 3.x release. The source runs `himalaya --version` once at start and stops with one error when the version is not 3.x.

## Configuration

Create `~/.config/himalaya/config.toml`:

```toml
[accounts.agent]
default = true
email = "agent@example.org"
display-name = "Agent"

imap.server = "imap.example.org"
imap.sasl.plain.username = "agent@example.org"
imap.sasl.plain.password.command = "pass show mail/agent"

smtp.server = "smtp.example.org"
smtp.sasl.plain.username = "agent@example.org"
smtp.sasl.plain.password.command = "pass show mail/agent"
```

IMAP is implicit TLS on 993 and SMTP implicit TLS on 465. The password comes from a command (`pass`, `secret-tool`), never from the file. Check the file with `himalaya -c ~/.config/himalaya/config.toml account check`.

## Commands the channel uses

| Command | Purpose |
|---|---|
| `himalaya --version` | Must name 3.x; checked once at start |
| `himalaya envelope list --page-size 100 --has-attachment --json` | One page of envelopes, newest first: `envelopes` (id, from, subject, hasAttachment) and `nextPage`; exit 3 with `errors` when some entries could not be listed, which the channel logs by id and code |
| `himalaya envelope list --page-size 100 --has-attachment --page-token <N> --json` | The next page, given by the `nextPage` of the previous one; `null` on the last page |
| `himalaya message read <id> --raw` | Raw RFC 5322 message: headers, Authentication-Results and body. The flags stay as they are; `--seen` would mark the message. It reads mail content: run it only for the channel, never to look at mail outside it |
| `himalaya attachment download <id> --dir <dir>` | Save the attachments of one message; inline parts are skipped unless `--inline` is given |
| `himalaya message send` | Send a raw MIME message read from standard input |

## Other useful commands

```bash
himalaya mailbox list
himalaya envelope list -m Sent --page-size 20
himalaya envelope search "from:john@example.com subject:meeting"
himalaya message read --raw 42
himalaya flag add -f seen 42
himalaya message move --to Archive 42
himalaya -a work envelope list
```

## Sending a message by hand

Pipe the message on standard input, so no editor opens:

```bash
cat << 'EOF' | himalaya message send
From: agent@example.org
To: owner@example.com
Subject: Status

Done.
EOF
```

A reply sets `In-Reply-To` to the Message-ID of the mail and `References` to the thread. The channel does this itself.

## Output and debugging

- `--json` prints structured output; without it the output is text.
- `himalaya --log-level debug envelope list` prints the protocol log.
- `himalaya <command> --help` shows the full syntax of a command.
- Message ids are relative to the mailbox. List again after a mailbox change.

## Checking the setup

Run `himalaya --version`: it must name 3.x. Run `himalaya envelope list --page-size 100 --has-attachment --json | jq -e '.envelopes | arrays | length'`: it must print the number of envelopes on the first page and exit 0. A himalaya error object exits non-zero. Print nothing else from that listing, and open no message with `himalaya message read`: mail is read only through the channel. `omc channel print-config --sources inbox,email` prints the MCP config of the source, not the mailbox state. Report the mailbox address from `OMC_EMAIL_ADDRESS`, the number of envelopes, and whether `OMC_EMAIL_AUTHSERV_ID` is set in the launch environment. Do not print passwords.
