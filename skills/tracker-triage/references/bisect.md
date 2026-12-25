# bisect: candidate ranking

## Commits

- `git log --first-parent <good>..<bad>`: one candidate per first-parent commit (a merge commit when the history merges pull requests).
- Changed files of each candidate: `git diff --name-only <sha>^ <sha>`.
- Refs that start with `-` are refused, so a ref cannot be read as a git option.

## Score

- 3 for each changed file equal to a frame path from `--frames` (the file part of `src/upload/client.py:10`).
- 1 for each other changed file in the directory of a frame path.
- 1 more for each changed file whose path has a segment equal to `--component`.

## Ordering

Highest score first. Equal scores keep the `git log` order, newest first. The list is cut to 20 candidates.

## Output

- Text: the label `ranking of candidates, not a reproduction`, then one line per candidate: rank, short sha, score, subject, and the changed files.
- `--json`: `{"label": ..., "candidates": [{sha, subject, files, score}]}`.

## Limits

Nothing is built, tested, or checked out. A candidate with score 0 changes no frame file or frame directory; it is listed because the range contains it. Use the ranking to choose the commit to test first.
