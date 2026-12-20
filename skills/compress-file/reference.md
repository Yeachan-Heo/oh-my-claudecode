# Compression Rules

Adapted from oh-my-pi `packages/coding-agent/src/compress/prompts/system.md` (MIT). Load this file only when compressing.

Copyright notice of the adapted text (oh-my-pi, MIT License), reproduced as the license requires:

```text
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

Compression is re-encoding, not word deletion. Re-frame each claim into a register whose grammar is punctuation and layout; the function words then have no work left and drop out.

## Procedure

1. Density gate: if the text already has few articles and copulas and telegraphic bullets, the remaining words are the payload. Keep it unchanged and report that no saving is worth it.
2. Split the source into atomic claims: one definition, obligation, default, or fact each.
3. Cut what the reader already knows. Keep what is specific to this tool, repo, or domain.
4. Cut restatements into one canonical line. Two statements of one rule with different scope are not restatements.
5. Hoist a repeated qualifier into one scope line, for example `All paths repo-relative.`
6. Re-encode by frame, then review the draft against the losses you declared.

## Frames

| English | Compressed |
| --- | --- |
| The `name` field is the stable launch identifier. | `name: stable launch id.` |
| You must call open before you can run code. | `MUST open before run.` |
| Without a value, the timeout defaults to 30 seconds. | `Without value: default 30s.` |
| Because navigation re-renders the page, refs go stale, so snapshot again. | `Navigation invalidates refs → re-snapshot.` |
| The action may be open, close, or run. | `action: open, close, run.` |
| This requires that the branch was already checked out. | `Requires prior checkout.` |

- Verbless assertion: `X true`, `X required`, `X unsupported`. The predicate carries the meaning; the copula goes.
- Label frame: `X: value`, one colon per line, never nested.
- Subject elision across a run: name the subject once, chain bare predicates.
- Scope declaration: one line that applies to everything after it (`Times in ms.`).

## Always delete

Articles; copulas; expletive `there` and `it`; complementizer `that`; relative pronouns; intensifiers; filler (`in order to` becomes `to`; `it is important to note that` becomes nothing); politeness; hedged framing (`you may want to consider`).

## Never delete

- Normative modals: MUST, NEVER, SHOULD, MAY. The RFC 2119 word is the instruction.
- Negation and exception: not, no, never, without, except, unless.
- Numbers, units, bounds, quantifiers: `at least 5`, `<=100`, `max 1 MiB`, `1-indexed`.
- Defaults with their direction and unit.
- Conditionals and causality: if, unless, because, since.
- True hedges. Deleting `approximately` or `usually` asserts certainty the source did not have.
- Exact strings: identifiers, API names, flags, paths, regexes, format literals, error text.
- Template syntax, verbatim and in place: `{{ var }}`, `{% if x %}`, `{% endif %}`, `{# note #}`, `${...}`, `%s`. Code substitutes them; renaming, reordering, or dropping one breaks the caller.
- YAML frontmatter between `---` fences: keys, values, and quoting unchanged. It is parsed, not read.
- XML-style structural tags the harness matches on (`<critical>`, `<instruction>`, `<example>`): keep the tags, compress only the prose inside them.
- Fenced code blocks and their language tags. Compress the prose around a block, never the code inside it.
- Examples that demonstrate a shape.
- Prepositions where the relation flips meaning: `read from X` is not `read to X`.
- Throw and failure conditions, and warnings about silent failure. They look like padding and are behavioral.
- Scar tissue: a line that looks redundant because it already prevents a mistake.

## Never ship

- External deixis such as `A`, `B`, or `the claim above`. Name the thing.
- Scratchpad residue: `Hmm`, `Actually`, `Wait`, abandoned clauses, goals revised mid-line.
- Layered corrections or dead branches. A cold reader cannot tell which pass won.
- Nested colons, and `…` or `?` used as operators.
- Prose that mixes instruction with data. Keep instructions in a marked channel: heading, tag, or MUST line.
- Private glyphs. Their legend costs more than they save.

## Stop rule

Stop deleting when the next deletion makes the reader guess. Correctness beats ratio. A saving under about 10% on already-dense text is a signal to keep the original, not to cut harder.
