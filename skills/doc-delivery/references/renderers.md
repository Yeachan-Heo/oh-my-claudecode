# Renderer selection

Read this when `document-renderer.mjs` has to choose a renderer. The script only selects. It never runs a renderer,
installs a skill or writes a configuration file.

## Order

1. `--renderer NAME` is given: that skill is used. The saved configuration is ignored, even when it is malformed.
2. A saved choice exists in `document-renderers.json` under the `.omc` root described below, or in the file named by `--config`:
   `{"pptx":{"skill":"house:slides","template":"/abs/board.pptx"}}`. Keys are `pptx`, `docx`, `xlsx` and `pdf`.
   The user writes this file; the skill never does. The root is the `.omc` that `resolveOmcStateRoot` returns (`scripts/lib/state-root.mjs`), chosen in this order:
   `OMC_STATE_DIR/<project>` when that is set; else the root of a `.omc-workspace` marker when it is a safe root; else the
   git root of the working directory (from any subdirectory; a linked worktree uses its own root, a submodule the
   superproject's); else `~/.omc` outside git. For a saved choice kept elsewhere, pass `--config FILE`.
3. `document-skills:<format>` is advertised: that skill is used.
4. Exactly one advertised `<format>` or `<namespace>:<format>` skill: that skill is used.
5. Several candidates: exit 2 with the list. Ask the user which one. Do not save the answer unless the user asks.
6. No advertised candidate: `pptx`, `docx` and `pdf` fall back to `omc docs export` (pandoc). `xlsx` has no renderer
   and the script exits 1.

An explicit or saved renderer that is not advertised is an error. Nothing is replaced silently, and the fallback is not
used in its place.

Discovery (step 3 and 4) is the default by design, with no switch. When a skill is advertised for a format, `/doc-delivery`
hands the document to that skill, not to pandoc, for that format. The skill's manual-only status is the only guard. The
script has no option that picks `omc docs export` over an advertised skill for that format: pandoc is used for it only when
no skill for the format is advertised in the session.

## Formats

- `pptx`: a skill renderer when one is advertised, because its template and layouts come from that skill. Otherwise
  `omc docs export`; each `#` heading starts a slide.
- `docx`: `omc docs export` with `--reference-doc` keeps the styles of a reference document.
- `pdf`: `omc docs export`. It needs typst or xelatex on PATH. A `--template` cannot be applied by that fallback: with no advertised pdf skill the script exits 1. An advertised pdf skill is selected like any other renderer and receives the template; whether it applies one is that skill's contract, so the script does not refuse it.
- `xlsx`: a skill renderer only.

## Fallback command

The `omc-docs-export` result carries `command`, an argument array for callers that spawn without a shell, and `shellCommand`: the same words, each in single quotes with every `'` written as `'\''`, for a POSIX shell. The skill runs `shellCommand`, so a file name with spaces or shell metacharacters stays one argument.

## Template

`--template FILE` names a file that must exist. A saved template is used only with its saved renderer, and it must be an absolute path (or start with `~`): a relative
one is refused, because it would be read from the working directory. `--template` on the command line stays relative to it. The script
resolves the path before it returns it.

## Handoff to a skill renderer

Pass the confirmed Markdown and the `template` from the script output. Keep the text as confirmed. Do not add outline
approval that the user has not given.

For a native renderer, return the deck or document URL the renderer reports. For a file renderer, return the file path.
A renderer failure is reported as a failure. Do not claim completion and do not switch renderers.

## Report

Name the renderer that produced the output (the skill name, or `omc docs export`) and the output path. Selecting a
renderer is not a render: report only what the renderer returned.

## Publication

Choosing a renderer is not permission to publish or share the document. Publish or share only when the user asks for it.

## Verifying a rendered deck (pptx)

- Inspect every rendered slide with the tools available. Check for visual defects, that each title matches the confirmed
  outline, and that each data slide's highlighted claim matches its source.
- Keep a verification table: one row per final slide, with each check and its result.
- A failed check, or a missing way to inspect the slides, keeps the file a draft. Say so in the report.
- Repair and re-render at most two rounds. After a re-render, repeat every check for every final slide and rebuild the table.
- Verification does not grant permission to publish.
