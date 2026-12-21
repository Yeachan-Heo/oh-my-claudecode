---
name: doc-delivery
description: Export a Markdown document to PPTX, DOCX, PDF or Markdown with pandoc, after the user confirms it.
argument-hint: "<file.md> [pptx|docx|pdf|md]"
disable-model-invocation: true
---

# Document Delivery

Begin the response with the line `Document Delivery`.

1. Source: use the `file.md` argument. Without one, have the `writer` agent (`Task(subagent_type="oh-my-claudecode:writer", ...)`) draft Markdown. For slides, start each slide with a `#` heading.
2. Show the text to the user and wait for confirmation. Change only what the user asks for.
3. Run `omc docs export <file.md> --to <format>`. Formats: `pptx`, `docx`, `pdf`, `md`. The output is `<file>.<format>` next to the source. For `md` the source is already `<file>.md`, so pass `--out <file>-export.md` (or another name that is not the source). Never pass `--out` that names the source file.
4. Exit 2: a tool is missing. Report the install line the command printed (pandoc; PDF also needs typst or xelatex). Do not install software.
5. Exit 1: read the printed message. If the output exists, ask before replacing it and rerun with `--force` only after a yes. If it says the output would overwrite the input file, choose another `--out` name; do not use `--force`. Any other exit 1 (for example a pandoc failure) is reported with its message; do not retry it with `--force`.
6. Report the output path and format.
