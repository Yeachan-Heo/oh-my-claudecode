---
name: graph-design
description: Design an OMC graph descriptor through a guided interview grounded in repository evidence. Shows a diagram and every node text for acceptance, then saves and validates the descriptor. Running the graph is a separate request.
argument-hint: "[what the pipeline should do]"
disable-model-invocation: true
metadata:
  credits:
    zeroshot: npm/zeroshot/skills/zeroshot-graph-design/SKILL.md
    author: The Open Engine Company
    license: MIT
---

# Graph design

<!-- Adapted from zeroshot/npm/zeroshot/skills/zeroshot-graph-design/SKILL.md (MIT, The Open Engine Company). -->

Design a reusable graph for `omc graph run`. Ask only about choices that change its behavior. Starting a run needs a separate request.

## Confirm the starting point

Unless the user already named the purpose and repository, begin with:

> I'll assume you want a reusable pipeline for the repository in `<current directory>`. Is that right, or do you have a different purpose or repository in mind?

If the process is not a code change, design it from the node kinds below instead of code-change defaults. Wait for the answer before proposing a graph.

## Inspect and propose

Read repository guidance (AGENTS.md, CONTRIBUTING, README), scripts (package.json scripts, Makefile), CI configuration and representative code. Use read-only inspection. Name each routine and change-specific check by its command and path.

- Use the repository's own build, format, lint, type and test commands. Scope expensive suites the way the repository already does.
- A missing service or credential: name the dependency and ask how to handle it. Missing evidence never counts as a pass; label the draft provisional until the evidence exists.

## Node kinds and limits

- `command`: one shell line. `effect_policy` is `side_effect_free` or `idempotent`; built-in executors reject `reconcile`.
- `agent`: read-only, with only Read, Glob and Grep. An agent that must change files is a command node instead; say so when you propose one.
- `human-approval`: exactly one fixed outgoing edge. It runs only interactively (`! omc graph run <file>`).
- `human-ask` and `gate`: need `OMC_GRAPH_WAITS=1`; see the graph skill.
- `conditional` and `back_edge`: built-in executors emit a route only with `OMC_GRAPH_OUTPUT_ROUTE=on` (a `ROUTE:` or `SCORE:` line of the node result; see the graph skill). Without it the run fails with `route_required`. Prefer `fixed` edges and `fan_out`/`join` pairs.

Set `timeout_ms` and `max_attempts` on each executable node and explain them in one sentence. Leave optional budgets unset unless the user asks for them.

## Keep the graph lean

Start with one implementing node and one independent review. Add a node only for distinct work or a distinct check. Run independent reviews in parallel and serialize work that competes for the same files. Each node text states the task, the responsibility, the applicable checks and the expected result. Reviewers inspect and verify without repairing. Keep git commands out of reviewer texts. Resolve ambiguity during the interview, because agent nodes cannot ask questions.

## Show the proposal

Explain the repository evidence behind each check. Draw the graph in an inline ASCII code block using node titles, forks, joins and high-level conditions only, for example:

```text
[Implement]
     |
     +----> [Review code] ----+
     |                        |
     +----> [Run tests] ------+
                              |
                        [Verify]
```

Right below the diagram, quote each node's authored text verbatim in a labeled fenced text block: `instructions` for agent nodes, `command` for command nodes, `prompt` for human-approval nodes. Structural nodes need no text.

Invite feedback. After each revision, show the updated diagram and all current node texts together. Wait for explicit acceptance; silence is not acceptance.

## Save and validate

After acceptance:

1. Choose a `run_id` unique to this pipeline. Rerunning the same `run_id` resumes the run instead of starting over. Default file: `.omc/graphs/<name>.json`. Ask only when the file exists and the replacement is unclear.
2. Write the draft with `descriptor_version` 1, `run_id`, `revision_id`, `goal`, `nodes`, `edges`, `entry_node_ids`, `concurrency_limit` and `terminal_verification_node_id`. Leave out `descriptor_hash`; `omc graph run` seals the draft.
3. Run `omc graph validate .omc/graphs/<name>.json`. Exit 0: report the digest and every warning. Exit 2: fix each listed issue and validate again. Do not claim the graph is valid without exit 0.
4. Read the file back and compare its node texts with the accepted version.

Stop there and tell the user how to run it, without starting the run:

- with a human-approval node: `! omc graph run .omc/graphs/<name>.json`, typed interactively;
- otherwise: `omc graph run .omc/graphs/<name>.json`, once the user asks for the run.
