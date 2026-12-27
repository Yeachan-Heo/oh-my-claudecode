# Watch gate

`omc verify-pr watch-gate <n> --repo <owner/repo>` polls the PR every 120 s through `gh pr view --json state,headRefOid`
and prints only:

- `resync <sha>`: a head that needs a round. The head becomes in-flight.
- `stop merged` or `stop closed`: the PR is no longer open. The gate exits.

Silence means nothing changed. Silence starts no turn. Start the gate under the Monitor tool so that each printed line wakes the session.

Exit codes: 0 when the PR is no longer open or after `--once`; 3 when another gate already owns the PR; 4 when the gate gives up:
five polls failed in a row, a `--once` poll failed, or the state body has an invalid shape. Before exit 4 the gate prints
`stop failed <reason>` on stdout, so a Monitor-driven gate that has died still wakes the session.

State: `<omc state root>/state/verify-pr-watch/<n>.json` with `pr`, `registrationNonce`, `seq`, `verifiedHeads`,
`inFlightHeads`, `deferredHeads`. Writes go through the file lock. A state body that holds only identity keys is refused.

A head that moves while a round is in flight is deferred. When `--complete <sha>` marks the in-flight head verified,
the next poll prints `resync` for the deferred head.

Operations (on the same command, without a poll):

- `--start`: register a new round and print its sequence number.
- `--complete <sha>`: mark an in-flight head verified.
- `--release`: give the in-flight heads back so the next poll resyncs them. With `--reset-cursor` the verified heads are forgotten too.
- `--restart`: clear the in-flight and deferred heads.

Round order: `prepare --watch` registers the round and marks its head in flight. After the round is posted or finished, run
`--complete <head>`. If the round is refused or aborted, run `--release`. `--restart` clears a gate that is stuck on an in-flight head.

Ownership: the gate holds `<n>.owner.json` for its lifetime. A second gate for the same PR exits with code 3.
Use `--once` to poll one time and exit.
