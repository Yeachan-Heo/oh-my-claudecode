<!-- Adapted from the beads project (MIT): .agent/workflows/resolve-beads-conflict.md. -->

# Resolving Dolt Conflicts in Beads

Beads stores its issues in Dolt, which merges natively with a three-way merge, similar to git. When a pull leaves conflicts, resolve them table by table. Choose a side for each table after reading its rows.

Do not resolve every table with one bulk `ours` or `theirs`: that chooses a winner, it does not resolve the conflict (see the `fix-merge-conflicts` skill).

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

The form with a table argument is not verified against the Dolt documentation. Before you run it, check the argument order with the Dolt version in use. If the call fails, stop and report the error. Do not fall back to a bulk resolution.

## 4. Verify

```bash
bd sql "SELECT * FROM dolt_conflicts"
```

This query must return no rows.

```bash
bd list --json > /dev/null || echo "bd list failed: fix this before pushing"
```

Do not pipe `bd list --json` into `head`. A pipe hides the exit code of `bd`, so a failure looks like success.

## 5. Push

```bash
bd dolt push
```

## Legacy JSONL Conflicts

If the conflict is in `.beads/issues.jsonl` from an older setup, resolve the git conflict in that file by hand, then import it:

```bash
bd import -i .beads/issues.jsonl
git add .beads/issues.jsonl
git merge --continue
```
