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
3. Run `omc docs export <file.md> --to <format> --out <file>.<format>`. Formats: `pptx`, `docx`, `pdf`, `md`.
4. Exit 2: a tool is missing. Report the install line the command printed (pandoc; PDF also needs typst or xelatex). Do not install software.
5. Exit 1: the output exists or the path is refused. Ask before replacing an existing file; rerun with `--force` only after a yes.
6. Report the output path and format.
