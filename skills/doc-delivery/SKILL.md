---
name: doc-delivery
description: Export a Markdown document to PPTX, DOCX, PDF, XLSX or Markdown after the user confirms it. An advertised document skill renders it; otherwise omc docs export (pandoc) does. XLSX needs an advertised skill.
argument-hint: "<file.md> [pptx|docx|pdf|xlsx|md]"
disable-model-invocation: true
---

# Document Delivery

Begin the response with the line `Document Delivery`.

1. Source: use the `file.md` argument. Without one, have the `writer` agent (`Task(subagent_type="oh-my-claudecode:writer", ...)`) draft Markdown. For slides, start each slide with a `#` heading.
2. Show the text to the user and wait for confirmation. Change only what the user asks for.
3. Choose the renderer for `pptx`, `docx`, `pdf` or `xlsx` (skip for `md`). Pass one `--available-skill` for each document skill advertised in this session. Keep `--template '<template>'` and `--renderer '<name>'` before `--` only when the user names them; delete them otherwise:
   ```bash
   for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/doc-delivery" "${OMC_PLUGIN_ROOT:-}/skills/doc-delivery"; do [ -f "$H/scripts/document-renderer.mjs" ] && break; H=; done; [ -n "$H" ] || { N=$(node -p '(require("child_process").spawnSync("npm root -g",{encoding:"utf8",timeout:5000,shell:true,env:{...process.env,NoDefaultCurrentDirectoryInExePath:"1"}}).stdout||"").trim()' 2>/dev/null); [ -n "$N" ] && [ -f "$N/oh-my-claude-sisyphus/skills/doc-delivery/scripts/document-renderer.mjs" ] && H="$N/oh-my-claude-sisyphus/skills/doc-delivery"; }
   if [ -n "$H" ]; then node "$H/scripts/document-renderer.mjs" --format '<format>' --available-skill '<name>' --template '<template>' --renderer '<name>' -- '<file.md>'; else echo "document-renderer: script not found"; fi
   ```
   Every value from the user or from a file name that goes into a command in steps 3 and 4 (`<name>`, `<template>`, `<format>`, `<file.md>`, `<file>`; also for `md` and on the manual path) is one single-quoted word, with each `'` in it written as `'\''`. Exit 0 with `skill`: invoke that skill with the Markdown and `template`. Exit 0 with `renderer: omc-docs-export`: go to step 4 and run its `shellCommand`. Exit 2: list the candidates and ask which one. Exit 1: report the message and do not switch renderers. The block prints `document-renderer: script not found` when no copy of the script can be located: go to step 4 without a renderer choice. Details: `references/renderers.md`.
4. Run the `shellCommand` from the script's JSON exactly as given: it is the `command` array with every word single-quoted for a POSIX shell, and it carries `--out` and, when a template was chosen, `--reference-doc` with the template. Do not rebuild the command from `command` by hand. For `md`, and when the block printed `script not found`, run `omc docs export '<file.md>' --to '<format>' --out '<file>.<format>'` (write a name that starts with `-` as `./<name>` in `<file.md>` and `<file>`, so that neither `omc` nor pandoc reads it as an option), adding `--reference-doc '<template>'` when the user named a template for `pptx` or `docx`; a template cannot be applied to `pdf`, so say that in the report. Formats for `omc docs export`: `pptx`, `docx`, `pdf`, `md`. `xlsx` has no such renderer: without an advertised skill, report that no renderer exists. For `md` the source is already `<file>.md`, so pass `--out '<file>-export.md'` (or another name that is not the source). Never pass `--out` that names the source file.
5. `omc docs export` exit 2: a tool is missing. Report the install line the command printed (pandoc; PDF also needs typst or xelatex). Do not install software.
6. Exit 1: read the printed message. If the output exists, ask before replacing it and rerun with `--force` only after a yes. If it says the output would overwrite the input file, choose another `--out` name; do not use `--force`. Any other exit 1 (for example a pandoc failure) is reported with its message; do not retry it with `--force`.
7. Report the output path, the format and the renderer that produced it.
