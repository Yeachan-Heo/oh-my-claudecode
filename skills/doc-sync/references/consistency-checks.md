# Cross-doc consistency checks

Load this file only in doc-sync Step 5. Each check compares one value across the docs and the project's own files. Report every mismatch. Fix a mismatch only when Step 2 allows it.

## Checks

1. **Version.** The current version in `package.json`, `pyproject.toml`, `Cargo.toml`, or `VERSION` should match the version the README install or badge lines show. Read the version from the manifest, not from memory.
2. **Changelog entry.** If the project keeps a CHANGELOG and has a version, the CHANGELOG should have a heading for that version or an unreleased section that lists the shipped change. Report a missing heading; do not invent one.
3. **Links.** Each relative link in a changed doc must point to an existing file or anchor. Check the target, not just the text.
4. **Counts.** A count in prose or a table (for example "42 commands") should match the directory listing it describes. Update a count only when the listing is clearly its source.
5. **Feature lists.** A feature named in the README should exist in the code or in the skills directory. Report a name that does not exist; do not delete it.
6. **Badges.** Badge URLs should point to the repository and package the project actually publishes.

## Output

For each check, state pass, mismatch, or not applicable, with the file and line. A check that could not run is "not applicable", with the reason.
