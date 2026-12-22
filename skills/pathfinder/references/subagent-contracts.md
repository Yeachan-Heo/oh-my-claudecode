# Pathfinder subagent contracts

Read this file before deploying any subagent in the pathfinder phases. Every subagent returns the same four sections, in this order. The orchestrator rejects a response that lacks any of them and redeploys that subagent with the same scope.

## Common response format

1. **Sources consulted**: every file read, as `path` with the line ranges opened. A file listed without ranges counts as not read.
2. **Concrete findings**: exact function names, call sites and data flow, each with `path:line`. No finding without a location.
3. **Mermaid diagram(s)**: only when the phase asks for one. Every node is labelled `Name<br/>path:line`. Node labels without a location fail the citation check.
4. **Confidence and gaps**: what was not read, what was inferred and from which lines, and what would change the conclusion.

Grep results are evidence only after the cited lines were opened. A subagent that drew a flowchart from memory must redo it from source.

## Feature Discovery (phase 0)

Scope: the source tree and the top-level README and CLAUDE.md. Built artifacts (`dist/`, `bridge/`, `node_modules/`, generated files) are out of scope.

Returns a flat list. Each feature has:
- `name`: a short noun phrase
- `entry points`: `path:line` where the feature begins (command, route, hook, exported API)
- `core files`: the files that hold most of its logic
- `purpose`: one sentence
- `boundary reason`: directory, import graph or naming, whichever decided the split

Does not draw diagrams and does not judge duplication.

## Flowchart (phase 1, one per feature)

Scope: one feature, as approved in phase 0. Reads outside the feature only to follow calls into other features, and records those calls as external dependencies.

Required:
- primary happy path from entry point to terminal state
- side effects: database writes, HTTP calls, file I/O, process spawns, each with `path:line`
- error and fallback branches, drawn only when they change the shape of the path
- a Mermaid `flowchart TD` with every node labelled `Name<br/>path:line`
- an "External dependencies" list at the bottom: other features it calls, each with `path:line`

## Within-Feature Duplication (phase 2, first subagent)

Scope: one feature's flowchart and source files, approved in phase 0.

Reports only repetition worth consolidating: repeated logic with the same inputs and outputs, copied helpers, parallel code paths for the same operation. Each finding lists at least two locations `path:line` and says why a shared function would or would not be safe. Trivial repetition (short literals, test fixtures, boilerplate required by a framework) is not reported.

## Cross-Feature Duplication (phase 2, second subagent)

Scope: all flowcharts from phase 1 together with the source they cite.

For each concern that appears in more than one feature, reports:
- (a) the concern, named in one phrase
- (b) every location as `path:line`, at least two
- (c) why the copies diverged, with the evidence
- (d) a verdict: `specialization` (different trust model or data source) or `accidental` (same job, drifted apart)

Examples of concerns to look for: multiple capture paths, parallel queue implementations, duplicated storage or migration code, repeated agent scaffolding, parallel parsing layers.

## Rejection rules for the orchestrator

Reject and redeploy when a response:
- has a finding without `path:line`
- cites a line range that was not opened
- draws a node without a location
- marks a duplication with fewer than two locations
- judges something as duplicated or specialized without the evidence for (c)

Do not edit a subagent's findings. Ask for a corrected response with the same scope.
