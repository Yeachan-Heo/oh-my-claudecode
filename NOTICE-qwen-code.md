# Notice: files adapted from qwen-code

The files below are adapted from the `agent-reproduce-align`,
`agent-reproduce-feature`, `repo-hygiene`, `find-simplifications`, `docs-audit-and-refresh` and
`semantic-grep-install` skills of qwen-code (https://github.com/QwenLM/qwen-code),
licensed under the Apache License, Version 2.0 (https://www.apache.org/licenses/LICENSE-2.0). Each script
keeps the upstream path in its header comment; the Markdown files are listed
with their upstream path only.

| Adapted file | Upstream file (`.qwen/skills/` unless the path is given in full) |
| --- | --- |
| `skills/agent-reproduce-align/scripts/compare_traces.py` | `agent-reproduce-align/scripts/compare_traces.py` |
| `skills/agent-reproduce-align/scripts/normalize_trace.py` | `agent-reproduce-align/scripts/normalize_trace.py` |
| `skills/agent-reproduce-align/scripts/run_pair_capture.sh` | `agent-reproduce-align/scripts/run_pair_capture.sh` |
| `skills/agent-reproduce-feature/scripts/capture_state.py` | `agent-reproduce-feature/scripts/capture_state.py` |
| `skills/agent-reproduce-feature/scripts/llm_dump.py` | `agent-reproduce-feature/scripts/llm_dump.py` |
| `skills/agent-reproduce-feature/scripts/run_tmux_capture.sh` | `agent-reproduce-feature/scripts/run_tmux_capture.sh` |
| `skills/agent-reproduce-feature/scripts/run_with_mitm.sh` | `agent-reproduce-feature/scripts/run_with_mitm.sh` |
| `skills/agent-reproduce-align/references/alignment-workflow.md` | `agent-reproduce-align/references/alignment-workflow.md` |
| `skills/agent-reproduce-feature/references/capture-workflow.md` | `agent-reproduce-feature/references/capture-workflow.md` |
| `skills/agent-reproduce-align/SKILL.md` | `agent-reproduce-align/SKILL.md` |
| `skills/agent-reproduce-feature/SKILL.md` | `agent-reproduce-feature/SKILL.md` |
| `skills/repo-hygiene/SKILL.md` | `repo-hygiene/SKILL.md` |
| `skills/find-simplifications/SKILL.md` | `find-simplifications/SKILL.md` |
| `skills/docs-audit/SKILL.md` | `docs-audit-and-refresh/SKILL.md` |
| `skills/repo-hygiene/references/scan.md` | `repo-hygiene/references/scan.md` |
| `skills/repo-hygiene/references/fix.md` | `repo-hygiene/references/fix.md` |
| `skills/find-simplifications/references/survey.md` | `find-simplifications/references/survey.md` |
| `skills/find-simplifications/references/land.md` | `find-simplifications/references/land.md` |
| `skills/docs-audit/references/checklist.md` | `docs-audit-and-refresh/references/audit-checklist.md` |
| `skills/semantic-grep-install/SKILL.md` | `packages/core/src/skills/bundled/zvec-grep-install/SKILL.md` |

## License text

The Apache License, Version 2.0 is in `LICENSES/Apache-2.0.txt`, which ships in the
npm package next to this notice.

## Upstream copyright notices

The upstream `LICENSE` file on the `main` branch of QwenLM/qwen-code ends its appendix with these
two copyright lines, which are copied here:

    Copyright 2025 Google LLC
    Copyright 2025 Qwen

The repository has no NOTICE file at the root of `main` (HTTP 404 on `NOTICE`), and the adapted files carry no copyright header upstream.
The attribution lines in the file headers and in the table above are therefore the only
per-file attribution the port carries. Re-check the upstream LICENSE and the adapted files before a release.

## Modified files

Each file below is modified from the upstream file named in the table. The list of
changes in the port follows it.

- `skills/agent-reproduce-align/scripts/compare_traces.py`: modified
- `skills/agent-reproduce-align/scripts/normalize_trace.py`: modified
- `skills/agent-reproduce-align/scripts/run_pair_capture.sh`: modified
- `skills/agent-reproduce-feature/scripts/capture_state.py`: modified
- `skills/agent-reproduce-feature/scripts/llm_dump.py`: modified
- `skills/agent-reproduce-feature/scripts/run_tmux_capture.sh`: modified
- `skills/agent-reproduce-feature/scripts/run_with_mitm.sh`: modified
- `skills/agent-reproduce-align/references/alignment-workflow.md`: modified
- `skills/agent-reproduce-feature/references/capture-workflow.md`: modified
- `skills/agent-reproduce-align/SKILL.md`: modified
- `skills/agent-reproduce-feature/SKILL.md`: modified
- `skills/repo-hygiene/SKILL.md`: modified
- `skills/find-simplifications/SKILL.md`: modified
- `skills/docs-audit/SKILL.md`: modified
- `skills/repo-hygiene/references/scan.md`: modified
- `skills/repo-hygiene/references/fix.md`: modified
- `skills/find-simplifications/references/survey.md`: modified
- `skills/find-simplifications/references/land.md`: modified
- `skills/docs-audit/references/checklist.md`: modified
- `skills/semantic-grep-install/SKILL.md`: modified

## Changes made in the port

The output directory is `.omc/repro-runs/`; the
scripts are referenced through `${CLAUDE_SKILL_DIR}`; the Claude Code state
root follows `CLAUDE_CONFIG_DIR`; the target side of the paired runner is named
`target`; the tmux and paired runners refuse to run in a provider session; the
wording refers to the project under test instead of a specific product. In
`repo-hygiene` and `find-simplifications`, the body refers to the project under
test instead of qwen-code; the `metadata.credits` block in the frontmatter names
qwen-code as the source. In `docs-audit`, the upstream consumers are replaced
with OMC surfaces. In `semantic-grep-install`, the wording is adapted to Claude
Code: a consent question comes before any install, the check uses `claude mcp get`,
and the connect step runs only when the zg help lists a Claude Code target.

## Other ported sources

Three more upstream projects supply text or method to the files named in the last column. Each is MIT licensed. The copyright lines are copied from the `LICENSE` file on each upstream `main` branch. No upstream project in this table has a NOTICE file.

| Source | Repository | Licence | Copyright line | Used in |
| --- | --- | --- | --- | --- |
| openclaw | https://github.com/openclaw/openclaw | MIT | Copyright (c) 2026 OpenClaw Foundation | `skills/test-audit/` (text from `.agents/skills/test-audit/CAMPAIGN.md`); `skills/adversarial-qa/references/campaign.md` (text from `auto-qa`) |
| oh-my-codex | https://github.com/Yeachan-Heo/oh-my-codex | MIT | Copyright (c) 2026 Yeachan-Heo | `skills/adversarial-qa/SKILL.md` (cycle, status lines and report contract of `ultraqa`) |
| oh-my-pi (Stencil Labs) | https://github.com/can1357/oh-my-pi, project site https://omp.sh | MIT | Copyright (c) 2025 Mario Zechner; Copyright (c) 2025-2026 Can Bölük; Copyright (c) 2026 Stencil Labs, Inc. | `skills/prompt-craft/SKILL.md` (text adapted from `.omp/skills/system-prompts/SKILL.md`: the description, the rule that every sentence MUST shift an agent decision, and the sections Tags, Normative language, Density and voice, Placement and anti-patterns and Checklist, which are the SP sections Tags, Normative Language, Density, Voice, Positioning, Anti-Patterns and Checklist; from `.omp/skills/tool-prompt-optimization/SKILL.md`: the description, the same rule and the Probe section); `skills/prompt-craft/references/tool-prompts.md` (text adapted from both files; the section Examples drive the contract comes from `system-prompts` only; the closing Example is OMC's own); `scripts/tool-prompt-probe.mjs` (method of `tool-prompt-optimization`; the implementation is OMC's own and calls the provider CLIs directly) |

## MIT License text (oh-my-pi)

The text adapted into `skills/prompt-craft/` comes from oh-my-pi and keeps this notice:

```text
MIT License

Copyright (c) 2025 Mario Zechner
Copyright (c) 2025-2026 Can Bölük
Copyright (c) 2026 Stencil Labs, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
