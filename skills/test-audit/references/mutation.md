# Mutation procedure

Used by [SKILL.md](../SKILL.md) (Mutation check) and by [the campaign procedure](campaign.md), step 6.

The mutation edits a production file in the user's working tree, which may hold uncommitted work. Mutations run one at a time across all lanes and reviewers. Before step 1, take the lock with `mkdir .omc/test-audit/mutation.lock`. If `mkdir` fails, another mutation holds it: wait 30 seconds and retry, up to five times. If it still fails, stop and show the user the lock path and the contents of its `owner` file, or say that there is none. Never remove a lock you do not own. Once you hold the lock, write the holder's lane and file into `.omc/test-audit/mutation.lock/owner`. Release the lock after step 7, as step 8 describes. No agent computes a digest, backs up, or edits a production file while another agent holds the lock. Run it this way:

1. Compute the sha256 digest of the production file with `sha256sum`.
2. Back up the file to `.omc/test-audit/mutation/<repo-relative path with / replaced by __>.<sha256>`, where `<sha256>` is the digest from step 1, and run `sha256sum` on the copy: it must equal that digest before the first edit. The path makes each backup name unique, so two files with one basename cannot overwrite each other.
3. Write `mutation in progress: <file> <backup> <original sha256>` to the lane ledger, with the backup path from step 2 and the digest from step 1.
4. Make one change to the production file. Run `sha256sum` on the changed file, then append ` mutated <sha256>` to the same `mutation in progress` line. Step 5 does not start before that line carries both digests.
5. Run the keeper. It must fail; record the failing test name. Restore the file from the backup in this same step, even if the keeper run fails, hangs, or is interrupted. Do not use `git checkout`: it also discards uncommitted work in that file.
6. Run `sha256sum` on the restored file. The digest must equal the original digest.
7. Remove the `mutation in progress` line from the ledger only after step 6 passes.
8. Release the lock: if `.omc/test-audit/mutation.lock/owner` names your lane, delete that file, then `rmdir .omc/test-audit/mutation.lock`. `rmdir` fails while the owner file exists, so the owner file always goes first. Never remove a lock whose owner names another lane.

On resume, read the ledger before anything else. If a `mutation in progress` line exists, compare the current sha256 of the named file with the digests on that line:

- Equal to the original digest: nothing to restore.
- Equal to the mutated digest: restore the file from the backup, then check that its digest equals the original.
- Anything else, or no `mutated` digest on the line: stop and ask the user which version to keep. Never restore over a file that matches neither digest.

Then clean up. Remove the `mutation in progress` line, and release the lock: if `.omc/test-audit/mutation.lock/owner` names your lane, delete that file, then `rmdir .omc/test-audit/mutation.lock`. A lock whose owner names your lane is released even without a ledger line, for example when the run stopped between steps 7 and 8. A lock whose owner names another lane stays in place. A lock with no `owner` file is not yours: follow the retry rule above.

One change per mutation, so a red keeper points at one contract.
