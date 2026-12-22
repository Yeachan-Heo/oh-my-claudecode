---
name: code-wiki
description: Generate a reference wiki for one repository (overview, architecture, module pages, Mermaid diagrams) and check it with a verifier script. Manual only; writes to .omc/code-wiki/ unless the user asks for the repo.
argument-hint: "[repo path or URL] [--out <dir>]"
level: 3
disable-model-invocation: true
metadata:
  credits:
    code-wiki-workflow: hermes-agent
    license: MIT
    url: "https://github.com/NousResearch/hermes-agent"
---

<!-- Ported in approach and wording from hermes-agent optional-skills/software-development/code-wiki/SKILL.md (MIT, Nous Research), adapted to OMC paths, tools and the verifier (scripts/verify-wiki.mjs). -->

# Code Wiki

Write reference documentation for one repository: what it contains and how the parts connect. This is for people who will read and maintain the code. It is not a strategic "why" narrative and not an answer about one function.

## When to Use

- The user asks to document a codebase, generate a wiki, or make architecture diagrams.
- Someone is onboarding to an unfamiliar repo and needs a stable reference that renders on GitHub.

Do not use this for one file or function (answer inline), one API endpoint, a strategic narrative, or a repo the user is actively changing in this session.

## Output Location

- Default: `.omc/code-wiki/<repo-name>/`. OMC adds only `wiki/` to `.omc/.gitignore`, so before writing, add `code-wiki/` to `.omc/.gitignore` if it is not there yet.
- Write into the repo (for example `--out docs/wiki`) only when the user asks for it explicitly.

## Procedure

### 1. Resolve the target

- Local path or current directory: `git rev-parse HEAD` gives `source_sha`. Repos without a commit cannot be verified; say so and stop.
- URL: `git clone --depth 50 <url> <tmp-dir>`, then use the clone as the repo root.
- Note in README that uncommitted edits are not described.

### 2. Scope

- Initial pass: scan at most 3 directory levels and document at most 10 modules.
- Pick modules by language: Python packages (`__init__.py`), JS/TS `src/<dir>` or workspace dirs, Rust crates, Go packages; otherwise top-level source directories.
- Rank by how many other modules import them, by size, and by mention in the README.
- Skip tests, vendored code (`vendor/`, `third_party/`), generated code and minified files.
- For a large repo or an "everything" request, estimate the page count first and list the modules. Continue with the list the user confirms.

### 3. Read before writing

Every component, function, class and diagram node must be found in the source with a read or a search first. Module pages cite `path:line` for each claim. Describe what the module does in its own terms; do not restate code as prose.

### 4. Write the pages

- `README.md`: overview paragraph, key concepts, entry points, and a module map table whose links are `modules/<name>.md`.
- `architecture.md`: components, one Mermaid flowchart (at most about 20 nodes; split larger ones), data flow, key design decisions.
- `modules/<name>.md`: purpose, responsibilities, key files with links, public API (signatures only), dependencies, gotchas.
- `diagrams/class-diagram.md`: the 5 to 10 most important types. Skip it for languages without classes and explain the structure in `architecture.md`.
- `diagrams/sequences.md`: 2 to 4 workflows traced through the code. Every participant must be a real component.
- `getting-started.md`: prerequisites from the manifests, install, first run, configuration.
- `.codewiki-state.json`: `repo_name`, `source_path`, `source_sha`, `generated_at` (UTC, ISO 8601), `generator`, `modules_documented`.

Templates for each page are in `references/templates.md`; read it when writing the pages.

Mermaid rules:
- Quote labels that contain special characters: `A["Tool / Agent"]`. Use `<br>` for line breaks.
- Shapes: `[]` component, `[(...)]` storage, `{{...}}` external service, `([...])` entry point. `-->` is a sync call, `-.->` an async or event flow.
- Generics in classDiagram use `~`: `List~Tool~`.
- No `%%{init}%%` blocks; GitHub fixes the theme.
- At most 50 nodes per diagram.

### 5. Re-runs

If `.codewiki-state.json` exists in the output directory, compare its `source_sha` with `HEAD`:
- Same SHA: ask whether to regenerate or keep the wiki.
- Different SHA: propose regenerating only the modules whose files changed, from `git diff --name-only <old-sha> HEAD`. Regenerating everything is acceptable when unsure.

### 6. Verify

Run the verifier. It needs no network and no install:

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/code-wiki" "${OMC_PLUGIN_ROOT:-}/skills/code-wiki"; do [ -f "$H/scripts/verify-wiki.mjs" ] && break; H=; done; [ -n "$H" ] && node "$H/scripts/verify-wiki.mjs" "<output-dir>" --root "<repo-dir>"
```

It prints `{ok, problems}` as JSON and exits 1 when a problem is found. It checks: every fenced block (backticks or tildes) is closed (a block still open at the end of the file is reported, and a shorter fence does not close a longer one); each Mermaid block has a known diagram type and a closed fence; brackets are balanced only in flowchart, graph and stateDiagram blocks; the 50-node limit applies only to flowchart and graph blocks; in `modules/*.md`, `path:line` citations must exist in the repo, and a backticked path is checked only when its first segment is an existing directory or it is a Key Files claim with a source or doc extension (a backticked path under an unknown directory is not checked); README module links must point to existing pages, with an optional `./` and `#fragment`; `.codewiki-state.json` names the repo's `HEAD`. Code inside closed fences is not checked. A passing result does not prove that every diagram parses or that every backticked path exists, so verify those against the source.

Fix each problem by re-reading the source and correcting the page. Do not delete a claim to make the check pass. If the `render_mermaid` tool is available (the `mermaid` group in `OMC_ENABLE_TOOLS`), render each diagram with it to confirm it parses.

### 7. Report

List the generated files, the output path, the verifier result, and anything not verified. For a clone in a temp directory, say it can be removed after review.

## Pitfalls

- Fabricated components or calls. Read the source first; a plausible diagram is the most common failure.
- Generic prose such as "this module is responsible for...". State the specific behavior.
- Documenting tests, generated code or vendored dependencies as product code.
- Writing into the repo without an explicit request.
