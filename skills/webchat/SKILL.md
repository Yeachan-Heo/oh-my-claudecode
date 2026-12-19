---
name: webchat
description: Move code context to a web chat by the clipboard and apply its answer. Needs OMC_WEBCHAT=1.
argument-hint: "[copy|paste|run] [instructions]"
disable-model-invocation: true
---

# Webchat

Use `omc webchat` when the model you work with is a web chat with no access to this repository. Off unless `OMC_WEBCHAT=1` is set.

## Commands

- `omc webchat copy --add f.ts --read g.ts --map "instructions"`: copies a package with a format header, the read-only files, the editable files, the tracked-file list (with `--map`, cut at `OMC_WEBCHAT_MAP_BYTES`, default 8000) and the instructions.
- `omc webchat paste [--dry-run] [--from-file answer.md]`: applies the answer on the clipboard. Every block is checked first; if one fails, nothing is written.
- `omc webchat run ...`: copies once, then offers each new answer on the clipboard. An empty input line applies it.

## Rules

- Paste the package into the chat and copy the answer back by hand.
- Paths must stay inside the repository. `.git`, `.claude`, `.omc`, `.env*`, keys and credential files are refused. A symbolic link that leaves the repository is refused for copy; `--add`/`--read` may name a link that stays inside it. Writes through any symbolic link are refused.
- Secrets in the package are masked; a SEARCH text that spans a masked value will not match.
- `OMC_WEBCHAT_COPY_CMD` and `OMC_WEBCHAT_PASTE_CMD` replace the clipboard tool with a shell command.
