# Tool prompts

A tool prompt teaches an agent when to choose the tool, which input shape to send, and which failures the agent owns. It is not API documentation and not implementation notes.

## Test for each sentence

Keep a sentence only if it changes an agent decision. The schema already states parameter names, types and `required`. Restate one of them only when a default, a direction or a routing choice depends on it.

## Anatomy

1. One-line purpose in the agent's vocabulary: "Structural code search over the syntax tree", not "wraps a parser library".
2. Input surface: operators, parameters, selectors, and the verbatim syntax the agent emits.
3. Worked examples: three to eight common shapes. Examples MUST be runnable; a JSON tool gets JSON examples.
4. Agent-owned failures: stale anchors, missing prefixes, invented values. Skip failures the tool recovers from silently.
5. Anti-patterns: WRONG and RIGHT pairs taken from real failed calls, never imagined ones.
6. A `<critical>` recap of three to six lines for agents that skip the body.

## Exclude

- Implementation file and function names, and module layout.
- Retry, recovery, normalization, caching and fuzzy matching.
- Complexity notes such as "O(n)", unless they change the strategy.
- Telemetry, log output, debug flags and environment variables the agent cannot set.
- Version history, deprecated parameters, and "this used to work differently".
- Plumbing between tools, such as "this calls read under the hood", unless the agent must coordinate with it.

## Examples drive the contract

- One correct example beats three paragraphs of grammar.
- A model copies the shape of the last example: put the canonical shape last.
- One WRONG and RIGHT pair removes a whole class of retries.

## Scar tissue

A line that looks redundant may record an incident. Run `git blame` on it and read the commit before you cut it.

## Example

WRONG: `lsp_diagnostics` with `file: "src"`, which names a directory.
RIGHT: `lsp_diagnostics_directory` with `directory: "src"`.
