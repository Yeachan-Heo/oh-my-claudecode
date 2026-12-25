---
name: memory-palace
description: Write the memory palace HTML page and report its path
argument-hint: "[--out <file>] [--people]"
disable-model-invocation: true
allowed-tools: Bash(omc memory palace *)
---

# Memory palace

Run `omc memory palace` with the arguments the user gave: `--out <file>` for another file, `--people` for the people view. It needs `OMC_MEMORY_PALACE=1`; without it, the command prints the hint, and that hint is the answer.

Reply with the path the command prints and nothing else. Do not open the HTML file: it holds the project's memory and must not enter the conversation.
