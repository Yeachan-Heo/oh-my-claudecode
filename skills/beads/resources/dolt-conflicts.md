<!-- Adapted from the beads project (MIT): .agent/workflows/resolve-beads-conflict.md. -->

# Resolving Dolt Conflicts in Beads

Beads stores its issues in Dolt, which merges natively with a three-way merge, similar to git. When a pull leaves conflicts, resolve them table by table. Choose a side for each table after reading its rows, and take one side for a whole table only when that side wins every conflicting row of it. When the rows of one table have different winners, resolve them row by row (`UPDATE` or `DELETE` on `dolt_conflicts_<table>`).

Do not resolve every table with one bulk `ours` or `theirs`: that chooses a winner, it does not resolve the conflict (see the `fix-merge-conflicts` skill, loaded through `skill-router`).

## 1. Check

```bash
bd doctor
bd dolt pull
```

If the pull reports conflicts, continue with step 2.

## 2. List the Conflicts

```bash
bd sql "SELECT * FROM dolt_conflicts"
```

Each row names a table and the number of conflicting rows in it.

## 3. Resolve Each Table

For each table in the list, read its conflicting rows first, then resolve that table with the table name as the argument:

```bash
bd sql "CALL dolt_conflicts_resolve('--ours', '<table>')"
# or
bd sql "CALL dolt_conflicts_resolve('--theirs', '<table>')"
```

The Dolt procedure `DOLT_CONFLICTS_RESOLVE(<option>, <table>)` takes the option first and then the table names. If the call fails, stop and report the error. Do not fall back to a bulk resolution.

## 4. Verify

```bash
bd sql "SELECT * FROM dolt_conflicts"
```

This query must return no rows.

```bash
bd list --json > /dev/null || echo "bd list failed: fix this before pushing"
```

Do not pipe `bd list --json` into `head`. A pipe hides the exit code of `bd`, so a failure looks like success.

## 5. Commit the Merge

Resolving the rows does not finish the merge. Commit it, so the resolution is part of the history that is pushed:

```bash
bd sql "CALL DOLT_COMMIT('-a', '-m', 'resolve dolt conflicts')"
```

If the commit fails, stop and report the error. Do not push an uncommitted merge.

## 6. Push

```bash
bd dolt push
```

The push must exit 0. If it fails, report the error; do not retry with a force option.

## Legacy JSONL Conflicts

If the conflict is in `.beads/issues.jsonl` from an older setup, resolve the git conflict in that file by hand, then import it:

```bash
bd import -i .beads/issues.jsonl
git add .beads/issues.jsonl
git merge --continue
```
