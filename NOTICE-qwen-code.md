# Notice: files adapted from qwen-code

The files below are adapted from the `agent-reproduce-align`,
`agent-reproduce-feature`, `repo-hygiene` and `find-simplifications` skills of
qwen-code (https://github.com/QwenLM/qwen-code), licensed under the Apache
License, Version 2.0 (https://www.apache.org/licenses/LICENSE-2.0). Each script
keeps the upstream path in its header comment; the Markdown files are listed
with their upstream path only.

| Adapted file | Upstream file (`.qwen/skills/`) |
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
| `skills/repo-hygiene/references/scan.md` | `repo-hygiene/references/scan.md` |
| `skills/repo-hygiene/references/fix.md` | `repo-hygiene/references/fix.md` |
| `skills/find-simplifications/references/survey.md` | `find-simplifications/references/survey.md` |
| `skills/find-simplifications/references/land.md` | `find-simplifications/references/land.md` |

Changes made in the port: the output directory is `.omc/repro-runs/`; the
scripts are referenced through `${CLAUDE_SKILL_DIR}`; the Claude Code state
root follows `CLAUDE_CONFIG_DIR`; the target side of the paired runner is named
`target`; the tmux and paired runners refuse to run in a provider session; the
wording refers to the project under test instead of a specific product. In
`repo-hygiene` and `find-simplifications`, the body refers to the project under
test instead of qwen-code; the `metadata.credits` block in the frontmatter names
qwen-code as the source.
