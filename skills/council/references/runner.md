# Council runner reference

Read this file when a round needs tuning, when a seat is blind for an unclear reason, or when a run directory must be interpreted in detail.

## Environment

All variables are read by the `omc council` command. The worker receives the resolved values; no variable is read again during the round.

| Variable | Default | Effect |
| --- | --- | --- |
| `OMC_COUNCIL` | unset (off) | Must be `1` to run a round. Anything else exits 1. |
| `OMC_COUNCIL_ROSTER` | providers whose CLI answers `--version` | Comma-separated seats from `codex`, `gemini`, `claude`. Seat letters follow this order. |
| `OMC_COUNCIL_PROVIDER_PROBE` | off | `1` makes each `--providers` name answer `--version` before planning (exit 2 otherwise) and skips the roster when `--providers` is given. Unset, `--providers` picks the seats only and the roster is resolved as before. |
| `OMC_COUNCIL_MAX_PARALLEL` | `2` | Maximum seats running at once, across all providers. |
| `OMC_COUNCIL_PROVIDER_MAX_PARALLEL` | `1` | Maximum concurrent calls per provider. |
| `OMC_COUNCIL_MAX_PARALLEL_CODEX`, `_GEMINI`, `_CLAUDE` | value of `OMC_COUNCIL_PROVIDER_MAX_PARALLEL` | Per-provider override. |
| `OMC_COUNCIL_CHAIR_FALLBACK_MAX` | `1` | Extra chair dispatches after a failed or rejected chair answer. `0` means one attempt. |
| `OMC_COUNCIL_REQUIRE_CONTEXT` | unset | `1` turns the artifact-path warning into exit 2. |
| `OMC_COUNCIL_QUOTE_VERIFY` | on | `0` skips quote checks; every answer is `valid-unverified`. |
| `OMC_COUNCIL_REQUIRE_GROUNDED_APPROVE` | off | `1` marks an APPROVE blind unless a code quote in it is verified. |
| `OMC_COUNCIL_DIFF_BASE` | `HEAD` | Base of the working-tree diff added to the evidence. |

A concurrency limit must be a whole number of at least 1; any other value falls back to its default. `OMC_COUNCIL_CHAIR_FALLBACK_MAX` accepts `0`.

## Modes

- **council** (default): the four phases below, with a chair synthesis.
- **debate** (`--mode debate`): `--rounds 1` to `10`, `--style quick|thorough|adversarial|collaborative`, `--critique cross|blinded`, `--words N`. Every seat answers in every round; round 2 onward shows the previous round's answers, labelled `Doradca N` when blinded. An answer scoring under 50 points gets one elaboration. Points: 25 each for a 50 to 1000 word length, a citation or link, a code block, and a reference to another seat. An answer of 50 to 74 is accepted and flagged. A round with fewer than two accepted answers is `incomplete` and ends the debate.
- **panel** (any of `--goal`, `--depth`, `--members`, `--persona`, `--providers`, `--max-calls`, `--research-first`, `--dry-run`): the council phases with personas, depth, a call preflight and a ratification by veto roles. See `references/personas.md`.

The verdict reading of a debate or panel summary is in `references/verdicts.md`.

## Evidence

Every seat and the chair receive the attached context files and the working-tree diff against `OMC_COUNCIL_DIFF_BASE` as untrusted data. Secrets in the diff are masked before it is sent. The rules follow the file of each hunk, read from its `diff --git` line: a source code file (by extension, a closed list: ts, tsx, js, jsx, mjs, cjs, mts, cts, py, go, rs, java, kt, rb, php, c, h, cc, cpp, hpp, cs, swift, scala) gets the full rules on a quoted value of 8 or more characters with a letter and a digit, the high-confidence rules on a line that holds a digit or a URL credential, and no change on any other line. Every other file, configuration included (env, yml, json, ini, toml, properties, sh, md, no extension or an unknown name), gets the full rules on every line. A hunk with no `diff --git` line counts as configuration. Known limit: an unquoted secret in a source code file, such as `aws_secret_access_key = wJalr7XUtnFEMI`, is sent unmasked. A diff longer than 256 KiB is cut and the cut is marked in the text; quotes from the cut part are not in the evidence. A diff longer than 16 MiB is not shown, and the text says so.

## Phases

1. **advice**: every seat answers the task alone.
2. **critique**: every seat with an answer reviews the other answers.
3. **revision**: every seat with an answer revises it against the critiques written by the other seats. A failed revision keeps the advice.
4. **chair**: candidates are the seats whose final answer is not rejected, in roster order. The first candidate whose dispatch succeeds and whose answer is not rejected writes the synthesis.

A failed dispatch never stops the round. The round continues with the seats that answered.

Each dispatch has a 10 minute limit. At the limit the seat's process tree is killed, and the dispatch counts as failed even when a child it started keeps stdout open.

## Run directory

`<state>/council/<run-id>/` holds:

- `request.json`: the resolved request (task, roster, context paths, limits, grounding options, mode, panel). It holds no credentials.
- `preflight.json`: panel runs only. The seats, the call count by phase, `maxCalls` and `exceeded`.
- `usage.jsonl`: one line per dispatch: `phase`, `seat`, `provider`, `bytes_in`, `bytes_out`, `ms`, `ok`. A `claude` seat also gets `cost_usd` when its answer reports `total_cost_usd` (the cost of that call in USD, as claude reports it); the field is absent otherwise. The summary's `usage` does not sum it.
- `stderr/<seat>.log`: stderr of each failed dispatch, prefixed with its phase.
- `chair.txt`: the chair's text, when a chair answer was accepted.
- `answers/<seat>.md`: panel runs only. The final answer of each seat.
- `state.json`, `rounds/<rNNN>_<seat>.md`, `retries/<rNNN>_<seat>/response.md`: debate runs only. `retries/` holds every elaboration that came back, including one that stayed under the gate; only the seats in `state.json` `accepted` count, and `summary.json` `seats[].answer` names the answer to quote. `state.json` lists each round with its `status`, `accepted`, `excluded` and `flagged` seats.
- `summary.json`: written last, atomically. It is the signal `omc council wait` waits for.

## summary.json

- `command`, `run_id`, `status`: `complete`, `partial` (also when no chair answer was written) or `failed`; `dry-run` for a panel run with `--dry-run`, which calls no seat and writes no other field; `error` and `status: "error"` when the worker crashed or could not start.
- `quorum`: `met`, `valid`, `blind_seats`. In a council round `met` means at least two valid seats; a panel needs the minimum from `quorumFor(depth)` in `scripts/lib/council/panel.mjs`; in a debate it means every round completed.
- `failed`: seat letters whose advice dispatch failed.
- `seats[]`: `seat`, `provider`, `status` (`valid`, `blind`, `failed`), `grounding`.
- `chair`: `seat`, `status` (the grounding status of the chair answer, or `failed`), `attempts`.
- `usage`: `dispatches`, `bytes_in`, `bytes_out`, `ms` summed over `usage.jsonl`.
- Debate runs add `mode: "debate"`, `rounds_completed`, and each seat's `flagged` and `answer` (the path of its accepted answer).
- Panel runs add `goal`, `depth`, `vetoes[]` (`seat`, `persona`, `reason`) and `ratified[]` (`seat`, `persona`, `verdict`, `chair`, `blind`): one record per veto-role seat, with `verdict` `none` when its call failed or no VERDICT line exists. A veto-role seat with no advice answer is not asked to ratify and gets `none`; so does every veto-role seat when the run has no chair synthesis. Only a `reject` verdict from a seat that is neither the chair nor blind is in `vetoes[]`.

Token counts are not reported: provider CLIs in this path do not return them.

## Grounding

Each seat's final answer is checked, once per round.

- Code quotes are inline code spans of 4 to 200 characters with call, block, assignment or statement shape (`(`, `)`, `{`, `}`, `=`, `;`). Other spans and longer spans are ignored. Spans are paired from the left, so prose between two spans is never a quote.
- A quote found in an attached context file or the diff is verified. A quote found only in the task is neither verified nor failed, and it does not ground an APPROVE.
- A quote found only in a documentation file (`.md`, `.mdx`, `.markdown`, `.txt`, `.rst`) is neither verified nor failed, and it does not ground an APPROVE.
- A quote found in no source is a fabricated quote.

Statuses:

- `valid-grounded`: at least one quote verified, no fabricated quote.
- `valid-unverified`: no checkable quote, or quote checks are off.
- `invalid-ungrounded`: a fabricated quote, or an answer over 1 MiB (`reason: response_oversized`). The seat becomes `blind`.
- `blind`: an APPROVE without a verified quote while `OMC_COUNCIL_REQUIRE_GROUNDED_APPROVE=1`.

Quote matching compares text after collapsing whitespace. It shows that the quote appears in the evidence, not that a seat read the file.

## Exit codes

- `omc council run`: 0 started (or a warning was printed), 1 off or blocked by `disableExternalLLM`, 2 bad roster (fewer than two seats), missing context file, or artifact path with `OMC_COUNCIL_REQUIRE_CONTEXT=1`.
- `omc council wait`: 0 summary written, 1 no run in `--run-dir` (no `request.json`) or the worker exited without a summary, 2 timeout (the round may still run).
- `omc council status`: 0 with `{"state":"running"}` or `{"state":"done","status":...}`; 1 with a message for a missing run or a dead worker. The worker's PID is kept in `worker.pid` in the run directory.
