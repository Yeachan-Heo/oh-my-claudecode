# Mutation procedure

Used by [SKILL.md](../SKILL.md) (Mutation check) and by [the campaign procedure](campaign.md), step 6.

The mutation edits a production file in the user's working tree, which may hold uncommitted work. Mutations run one at a time across all lanes and reviewers. Before step 1, take the lock with `mkdir .omc/test-audit/mutation.lock`; if `mkdir` fails, another mutation holds it, so wait and retry. Write the holder's lane and file into `.omc/test-audit/mutation.lock/owner`. Release the lock after step 7, as step 8 describes. No agent computes a digest, backs up, or edits a production file while another agent holds the lock. Run it this way:

1. Compute the sha256 digest of the production file with `sha256sum`.
2. Back up the file to `.omc/test-audit/mutation/<repo-relative path with / replaced by __>.<sha256>`, where `<sha256>` is the digest from step 1, and run `sha256sum` on the copy: it must equal that digest before the first edit. The path makes each backup name unique, so two files with one basename cannot overwrite each other.
3. Write `mutation in progress: <file> <backup>` to the lane ledger, with the backup path from step 2.
4. Make one change to the production file.
5. Run the keeper. It must fail; record the failing test name. Restore the file from the backup in this same step, even if the keeper run fails, hangs, or is interrupted. Do not use `git checkout`: it also discards uncommitted work in that file.
6. Run `sha256sum` on the restored file. The digest must equal the backup's digest.
7. Remove the `mutation in progress` line from the ledger only after step 6 passes.
8. Release the lock: if `.omc/test-audit/mutation.lock/owner` names your lane, delete that file, then `rmdir .omc/test-audit/mutation.lock`. `rmdir` fails while the owner file exists, so the owner file always goes first. Never remove a lock whose owner names another lane.

On resume, read the ledger before anything else. If a `mutation in progress` line exists, restore the named file from its backup, check the digest, and release the lock before any other work: if `.omc/test-audit/mutation.lock/owner` names your lane, delete that file, then `rmdir .omc/test-audit/mutation.lock`. A lock whose owner names another lane stays in place.

One change per mutation, so a red keeper points at one contract.
