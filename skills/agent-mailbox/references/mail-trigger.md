# Mail trigger for the agent mailbox

With `OMC_MAIL_TRIGGER=1` the mail trigger takes the mailbox from the `email` source: every listed mail is admitted, then it either starts one `claude -p` run (`delivery` `isolated`) or goes to the session (`inject`). It runs only when `<claude config dir>/.omc/mail/trigger.json` exists. Fields:

- `allowedSenders`: addresses or `@domains`. An empty list disables the account.
- `min`: `verified` (default), `asserted` or `unverified`. `verified` needs the optional `mailauth` package, which is checked at start.
- `maxAgeMinutes`: a whole number, at least 1. Older mail goes to the normal path.
- `tokens` (optional): an address token and the one sender it admits.
- `delivery`: `isolated` (default) or `inject`. `inject` needs `email:<sender>` in `OMC_CHANNEL_ALLOWED_SENDERS`.
- `deliver`: `true` sends the reply of an isolated run to the owner's Telegram or Discord bot. An off-record session sends nothing.
- `ingress` (optional): `port` and a `token` of at least 16 characters for the local `POST /hook/mail` receiver.

A mail refused on sender, level or age goes to the normal path, which has its own gates. A refused mail is not recorded as handled. A mail whose run fails is tried up to 3 times, 30 s apart, then logged. A temporary DNS error in a DMARC or DKIM check is retried, not refused. `dmarc=pass` in the pinned `Authentication-Results` header counts only when its `header.from` names the domain of the From address.
