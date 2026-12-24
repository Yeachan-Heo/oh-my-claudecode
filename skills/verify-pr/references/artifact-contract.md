# Artifact contract

A round is the directory `pr<n>-verify-<YYYYMMDD-HHMMSS>/` under the OMC state root. It holds:

- `report.md`: the deliverable. First line: `PR <n> round <r> verification — **Verdict: <word>** — <pass>/<total> scripted assertions passed, <fail> failed. Verified head: \`<40-hex>\``. The SHA is the head in `context.json`. The line is a paragraph, never a heading.
- `verdict.txt`: exactly one word: `merge-ready`, `findings`, `blocked` or `inconclusive`. It must match the report.
- `assertions.json`: `{"pass": n, "fail": n, "total": n}` with `pass + fail = total`. Counts only scripted assertions that ran. When `fail > 0`, `failures` lists one `{"id", "attribution"}` per failed assertion; the list length equals `fail`; `attribution` is `pr`, `harness` or `environment`.
- `boundary.json`: for container rounds `{"mode": "container", "detail": "boundary-gate.json"}`; for microvm, vm and host rounds, the same object as `executionApproval` in the host-held context. For microvm, vm and host rounds the checker refuses any content that differs from `executionApproval`; for container rounds it requires `mode` to be `container`.
- `boundary-gate.json` (container rounds): the container name, runtime, image and `nonceSha256`. It never holds the nonce.
- `mutations.json` (when the report claims per-commit coverage): `rows[]`, `coverageClaim: "per-commit"`, and `productionCommits` equal to `git log --no-merges base..head`. `rows[]` has at least one row for each of those commits.
- `logs/exec-<n>.log`: one file per `exec`. Container rounds: each log starts with `container-nonce: <nonce>`; only that first line is read as the nonce. The nonce scan reads only the first line of each log and is not limited by line count.
- `evidence/*.png`: optional captures. They are uploaded to the configured assets repository and branch and linked from the comment; without them only their names are listed (SKILL.md, Limits).
- `clone/`: the PR head checkout. It is PR-controlled and is never trusted for the verdict.
- `context.json` lives outside the round; it is host-held and its SHA-256 is the digest the checker takes.

The checker reads only these files and the host-held context. Editing a copy inside the round cannot change a verdict,
because `boundary.json` is compared with the host-held approval and `report.md` must carry the verdict from `verdict.txt`.
