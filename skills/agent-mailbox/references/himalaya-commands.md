<!-- Adapted from hermes-agent skills/email/himalaya/SKILL.md (MIT). -->

# himalaya commands for the agent mailbox

`himalaya` is a terminal email client that uses IMAP to read and SMTP to send. The `email` channel source and the reply path call only the commands below.

## Configuration

Create `~/.config/himalaya/config.toml`:

```toml
[accounts.agent]
email = "agent@example.org"
display-name = "Agent"
default = true

backend.type = "imap"
backend.host = "imap.example.org"
backend.port = 993
backend.encryption.type = "tls"
backend.login = "agent@example.org"
backend.auth.type = "password"
backend.auth.cmd = "pass show email/imap"

message.send.backend.type = "smtp"
message.send.backend.host = "smtp.example.org"
message.send.backend.port = 587
message.send.backend.encryption.type = "start-tls"
message.send.backend.login = "agent@example.org"
message.send.backend.auth.type = "password"
message.send.backend.auth.cmd = "pass show email/smtp"

folder.aliases.inbox = "INBOX"
folder.aliases.sent = "Sent"
folder.aliases.drafts = "Drafts"
folder.aliases.trash = "Trash"
```

Use `folder.aliases.<name>` directly under the account. The older `[accounts.NAME.folder.alias]` form is ignored by newer releases.

## Commands the channel uses

| Command | Purpose |
|---|---|
| `himalaya envelope list --output json --page-size 100` | New envelopes: id, sender, subject, attachment flag |
| `himalaya message export <id> --full` | Raw MIME of one message: headers and body |
| `himalaya attachment download <id> --downloads-dir <dir>` | Save the attachments of one message |
| `himalaya template send` | Send a MIME message read from standard input |

## Other useful commands

```bash
himalaya folder list
himalaya envelope list --folder Sent
himalaya envelope list --page 1 --page-size 20
himalaya envelope list from john@example.com subject meeting
himalaya message read 42
himalaya flag add 42 --flag seen
himalaya message move Archive 42
himalaya account list
himalaya --account work envelope list
```

## Sending a message by hand

Pipe the message on standard input, so no editor opens:

```bash
cat << 'EOF' | himalaya template send
From: agent@example.org
To: owner@example.com
Subject: Status

Done.
EOF
```

A reply sets `In-Reply-To` to the Message-ID of the mail and `References` to the thread. The channel does this itself.

## Output and debugging

- `--output json` prints structured output; `--output plain` prints text.
- `RUST_LOG=debug himalaya envelope list` prints the protocol log.
- `himalaya <command> --help` shows the full syntax of a command.
- Message ids are relative to the folder. List again after a folder change.
