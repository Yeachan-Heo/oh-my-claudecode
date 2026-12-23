# PR Program Snapshot Contract

Schema `omc_pr_program_snapshot_v1`. `scripts/collect-snapshot.mjs` writes it; `scripts/diff-snapshot.mjs` and `scripts/monitor-state.mjs` read it. The collector's only source is `gh pr list`, one call per repository and requested state.

## Shape

```json
{
  "schema_version": "omc_pr_program_snapshot_v1",
  "generated_at": "2026-12-18T10:00:00.000Z",
  "fingerprint": "<sha256 of the scope>",
  "scope": {
    "repositories": ["octo/app"],
    "author": null,
    "states": ["open"],
    "since": null,
    "limit": 200
  },
  "result_completeness": {
    "complete": true,
    "per_repo": [{ "repo": "octo/app", "state": "open", "fetched": 12, "complete": true }]
  },
  "rows": [
    {
      "ref": "octo/app#7",
      "repo": "octo/app",
      "number": 7,
      "url": "https://github.com/octo/app/pull/7",
      "title": "feat: example",
      "state": "open",
      "draft": false,
      "target_branch": "main",
      "head_sha": "<40 hex characters>",
      "updated_at": "2026-12-17T10:00:00Z",
      "checks": "passed",
      "review": "approved",
      "priority": "P1"
    }
  ]
}
```

## Keys

- `ref` is `repository#number`. It is unique within a snapshot. Titles are never keys.
- `fingerprint` is the sha256 of the JSON array `[repositories, author, states, since, limit]`, with the repositories and states sorted. Snapshots with different fingerprints do not share a baseline.

## Normalized values

| Field      | Values                                                                                       |
| ---------- | -------------------------------------------------------------------------------------------- |
| `state`    | `open`, `merged`, `closed`, `unknown`                                                        |
| `checks`   | `passed`, `failed`, `pending`, `unknown`. Any failed check wins over pending; no checks is `unknown`. |
| `review`   | `approved`, `changes_requested`, `pending` (review required), `unknown`                     |
| `priority` | `P0`, `P1`, `P2`, `unclassified`. Taken from the priorities file, never from CI state.      |

## Completeness

- Each repository is listed once per requested state with `gh pr list --repo <repo> --state <state> --limit <n>`, plus `--author` when set. gh filters by state on its side, so closed history does not use up the limit of an open scope.
- `per_repo` has one entry per listing. A listing is complete only when gh returned fewer rows than `n`.
- The snapshot is complete only when every listing is complete.
- The `since` filter runs after the count, so it never makes a listing complete.
- Only a complete snapshot with the same fingerprint may remove rows and advance the baseline. Otherwise a missing row is not a removal.

## Material fields

A row present in both snapshots is material when one of these fields differs:

`title`, `state`, `draft`, `target_branch`, `head_sha`, `checks`, `review`, `work_item`, `theme`, `priority`, `requirement_ids`, `depends_on`, `supersedes`, `description_digest`, `review_digest`.

Added rows and confirmed removals are material. A scope change is reported as `scopeChanged`. `updated_at` and `generated_at` are observation only: they never make a run material.

## State files

Under the state directory `<omc root>/state/pr-program/<id>/`, where `<omc root>` is the `.omc` of the git repository (`monitor-state.mjs --print-state-dir` prints it):

- `current.json`: the latest snapshot, written by the skill before each run.
- `baseline.json`: the last snapshot allowed to advance the baseline.
- `monitor.json`: `last_checked_at`, `next_due_at` (set when `--every` is given), `result_hash` (sha256 of the material view of the rows), `consecutive_no_change`, and `material_change`.

Writes are refused with `not_ignored` when the directory is inside a git repository that does not ignore it. A directory outside every repository (`OMC_STATE_DIR`, a workspace without a repository, `~/.omc`) is not checked.

## Privacy

Snapshots hold repository names, titles, and URLs from GitHub. Check them before pasting into a public place. The collector never reads or stores credentials; `gh` keeps them. Do not add tokens, local paths, or private hostnames to a snapshot.
