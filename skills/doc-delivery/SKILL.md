---
name: doc-delivery
description: Export a Markdown document to PPTX, DOCX, PDF or Markdown with a local pandoc, after the user confirms the text.
argument-hint: "<file.md> [pptx|docx|pdf|md]"
disable-model-invocation: true
---

# Document Delivery

Begin the response with the line `Document Delivery`.

1. Source: use the `file.md` argument. Without one, have the `writer` agent (`Task(subagent_type="oh-my-claudecode:writer", ...)`) draft Markdown. For slides, start each slide with a `#` heading.
2. Show the text to the user and wait for confirmation. Change only what the user asks for.
3. Choose the renderer for `pptx`, `docx`, `pdf` or `xlsx` (skip for `md`). Pass one `--available-skill` for each document skill advertised in this session, and `--template` or `--renderer` only when the user names them:
   ```bash
   for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/doc-delivery" "${OMC_PLUGIN_ROOT:-}/skills/doc-delivery"; do [ -f "$H/scripts/document-renderer.mjs" ] && break; done
   node "$H/scripts/document-renderer.mjs" --format <format> --available-skill <name> <file.md>
   ```
   Exit 0 with `skill`: invoke that skill with the Markdown and `template`. Exit 0 with `renderer: omc-docs-export`: go to step 4. Exit 2: list the candidates and ask which one. Exit 1: report the message and do not switch renderers. Details: `references/renderers.md`.
4. Run `omc docs export <file.md> --to <format> --out <file>.<format>`. Formats: `pptx`, `docx`, `pdf`, `md`.
5. `omc docs export` exit 2: a tool is missing. Report the install line the command printed (pandoc; PDF also needs typst or xelatex). Do not install software.
6. Exit 1: the output exists or the path is refused. Ask before replacing an existing file; rerun with `--force` only after a yes.
7. Report the output path, the format and the renderer that produced it.
