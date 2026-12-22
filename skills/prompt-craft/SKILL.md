---
name: prompt-craft
description: "Writing rules for prompts the model reads (system prompts, agent definitions, skill bodies, tool descriptions) and a probe that measures how much of a tool prompt its JSON schema already implies. Manual: invoke it when you edit such a prompt."
argument-hint: "[--tool <name> | --schema <file|json> --template <file|text> --name <tool>] [--show] [--provider <a,b>] [--samples <N>]"
disable-model-invocation: true
metadata:
  credits:
    source: ".omp/skills/system-prompts and tool-prompt-optimization (oh-my-pi)"
    author: Stencil Labs, Inc.
    url: "https://omp.sh"
    license: MIT
---

# Prompt Craft

Apply these rules when you write or edit a prompt the model reads. Each sentence MUST change a decision the model makes; cut the rest.

## Tags

- Use only the structural tags you need: `<system-conventions>`, `<critical>`, `<workflow>`, `<completeness>`, `<yielding>`, `<communication>`, `<stakes>`.
- A tag means exactly its name. NEVER invent ornamental tags such as `<north-star>` or `<protocol>`.
- Place `<critical>` rules at the start and at the end of a long prompt.

## Normative language

- RFC 2119 applies to MUST, REQUIRED, SHOULD, RECOMMENDED, MAY and OPTIONAL. NEVER and AVOID are aliases for MUST NOT and SHOULD NOT.
- Write the keywords in capitals and nothing else in capitals.
- Use SHOULD for a strong preference that a known tradeoff may override.
- Do not convert factual text, code, examples or schema into normative prose.
- Pair NEVER with a positive alternative whenever the negation is not obvious.

## Density and voice

- One claim per bullet. Keep bullets to 5 to 12 words unless several clauses constrain one parameter.
- Name a rule once, in its bold lead, and do not repeat it in the body.
- Give reasoning only when it changes the call.
- Remove politeness, hedging, closing summaries and time estimates.
- Write second person imperatives: "You MUST run the tests before you yield."
- Name the verification path: tests, lint, typecheck. AVOID "review your work".

## Placement and anti-patterns

- Critical constraints belong at both edges of a prompt; reference material belongs in the middle.
- AVOID emphasis tags and capital letters on ordinary words.
- AVOID "be efficient with tokens"; the model then abandons hard tasks early.
- AVOID "Don't do X" with no alternative. Write what to do instead.
- AVOID self-critique with no external check; the model cannot detect its own errors reliably.

## Checklist

- Every tag matches its content and no tag is ornamental.
- A prompt that uses NEVER or AVOID defines them as aliases.
- Each rule has a verification path or a positive alternative.
- Critical rules sit at both edges.

For a tool description, read [tool-prompts.md](references/tool-prompts.md) first.

## Probe

`--tool` reads the registry from `dist/`, so it needs an oh-my-claudecode checkout after `npm run build`. Run it from that checkout:

```bash
node scripts/tool-prompt-probe.mjs --tool <name> --show
```

The `--schema` form needs no `dist/`. Resolve the script, not your cwd. A compacted plugin install leaves `${CLAUDE_SKILL_DIR}` unsubstituted, so the loop also tries the plugin root:

```bash
for H in "${CLAUDE_SKILL_DIR}" "${CLAUDE_PLUGIN_ROOT}/skills/prompt-craft" "${OMC_PLUGIN_ROOT:-}/skills/prompt-craft"; do [ -f "$H/../../scripts/tool-prompt-probe.mjs" ] && break; H=; done
node "$H/../../scripts/tool-prompt-probe.mjs" --schema <file|json> --template <file|text> --name <tool>
```

- `--tool <name>` reads the live schema and description of a registered tool.
- `--schema` and `--template` take a file path or inline text. `--template` is the real prompt: the probe keeps its tags and blanks its prose.
- `--show` prints the schema and the outline and calls no model. Run it before you spend tokens.
- `--provider <a,b>` names the CLIs to ask: `claude`, `codex` or `gemini` (default `claude`). `--samples <N>` sets the samples per provider (default 3).
- `--template` that names a path which does not exist is an error. A prompt with spaces is taken as text.
- Each sample calls the provider CLI directly with the prompt on stdin, in a fresh temporary git repository (`codex exec` refuses to run outside one), removed afterwards. Only stdout is the answer; stderr is never scored.
- Isolation, as far as the CLIs allow it here:
  - `claude` runs with no tools, no MCP servers and no settings sources (`--tools ''`, `--strict-mcp-config`, `--setting-sources ''`).
  - `codex` and `gemini` run in read-only mode only. This repository has no flag for turning off their MCP servers or user configuration, so those still load.
  - Nothing here turns off managed settings, hooks, plugins or memory. The probe does not check whether `claude` still loads `CLAUDE.md` with `--setting-sources ''`; do not state that it does not.
- The probe calls the provider CLIs without a shell: it does not run on Windows.
- Samples run in parallel: run the probe in the background or with a longer timeout.
- The sandbox stops a sample from grepping your repository through its working directory. `claude` has no tools, so it reads no files; `codex` and `gemini` can still read absolute paths they know. State that limit when you report a result.

Reading the report: a real line is `recovered` when one sample writes a line with token Jaccard of at least 0.6 against it. It is `stable` when at least two of three samples do.

- A line every sample recovers from the schema alone is a prune candidate.
- A line no sample recovers is load-bearing: keep it.

Before you cut any line, run `git blame` on it and read the commit. Many lines record an incident such as a hallucinated flag, a repo scan or a fabricated anchor; keep those. The probe deletes nothing.
