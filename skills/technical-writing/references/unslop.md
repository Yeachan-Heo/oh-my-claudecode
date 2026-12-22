# Unslop rules and executable limits

Adapted from pstack's `unslop` by Lauren Tan, [upstream pstack](https://github.com/cursor/plugins/tree/main/pstack), with the existing technical-writing attribution retained. These numeric IDs are upstream identifiers: gaps are intentional and IDs must not be renumbered. Preserve meaning and the author's intended tone. Treat style rules as editorial review prompts, not permission to damage a technical term, literal example, quotation, source attribution or safety boundary.

## Stable rules

3. Remove trailing `-ing` phrases that add no fact, such as `highlighting` or `ensuring`.
5. Replace vague attributions such as `experts believe` with a named source, or delete the claim.
7. Cut AI vocabulary: `additionally`, `crucial`, `delve`, `enhance`, `foster`, `landscape`, `pivotal`, `showcase`, `testament`, `underscore`, `vibrant`.
8. Prefer `is` or `has` to `serves as`, `stands as`, `boasts` or `features`.
9. Replace `not just X, but Y` with the point itself.
10. Keep the number of ideas the subject needs; do not force threes.
11. Use one name for each thing and repeat it.
12. Use `from X to Y` only for a real scale.
13. Replace dash-aside constructions with periods or commas, rather than parentheses.
14. Use a colon before a list or example, not as a mid-sentence connector.
15. Avoid bolding every proper noun or acronym.
16. Remove a bold label and colon that merely repeat the line; a bold lead-in ending in a period may add new detail.
17. Use sentence case headings.
18. Remove decorative emojis.
19. Use straight quotes in authored prose, preserving literal quotations where fidelity matters.
20. Remove chatbot phrases such as `I hope this helps!` and `Let me know if`.
22. Respond directly instead of opening with praise or agreement.
23. Replace `in order to` with `to`; remove `it is important to note that` and other filler.
24. Use at most one hedge, `may`.
25. Replace generic conclusions with specific plans or facts.
26. Use concrete words instead of abstract metaphor nouns: `substrate`, `wedge`, `vector`, `nexus`, `primitive`, `harness`, `surface`, `scaffolding`, `paradigm`, `ratchet`, `north star`, `flywheel`.
27. Name a mechanism or number instead of a feeling. Remove a sentence that could appear unchanged in another project's docs.
28. Keep one idea per sentence; split sentences that need rereading.
29. Use active voice and name the actor unless unknown or irrelevant.
30. Cut adverbs, use a stronger verb, or give the number.
31. Use `use` rather than `utilize` or `leverage`.
32. Prefer literal language to metaphor, aphorism, personified code or figurative verbs.
33. Write whole sentences with articles and verbs; spell out arrows and abbreviations.

## Local scanner

`node scripts/quality-audit.mjs --unslop <file|->` reads one UTF-8 file or stdin. Output is JSON with `findings`, `semanticAuditComplete: false` and a human-review disclaimer. Each finding has numeric `ruleId`, exact `match`, 1-based `line`/`column`, and 0-based `offset`. Columns and offsets use JavaScript UTF-16 code units. Matches are case-insensitive and sorted by source position, then rule ID. Source line endings and locations are preserved.

The intentionally small executable subset is:

| Upstream ID | Candidate phrases matched |
| --- | --- |
| 5 | `experts believe` |
| 7 | The eleven exact vocabulary words listed above, not inflections |
| 8 | `serves as`, `stands as` only |
| 9 | `not just … but` on one line, at most 100 characters between, without sentence punctuation |
| 20 | `I hope this helps!`, `let me know if` |
| 22 | Line-start `Great question!` or `You're absolutely right.` / `!` |
| 23 | `in order to`, `it is important to note that` |
| 31 | Exact words `utilize`, `leverage` |

These are lexical **candidates**, not deterministic semantic violations. Even these words can be appropriate technical names. All other rules, and the unmatched portions of the rules above, remain manual editorial work. The scanner does not evaluate metaphor, forced threes, active voice, hedges, abstractness, relevance, correctness, heading style or tone. No candidate count is an audit score.

### Protected text and scope

The scanner masks fenced Markdown code blocks (backtick or tilde fences, including longer fences), indented code lines, inline backtick spans, blockquote lines, HTTP(S)/mailto/www URL tokens, and single-line straight/smart quoted literal examples. It preserves newlines and offsets while masking. Escaped straight quotes are supported; ordinary apostrophes inside words are not treated as quote delimiters. URL destinations are protected; human-readable link labels remain prose. An unclosed fence conservatively masks to EOF.

This is a bounded Markdown/text scanner, **not** a Markdown, HTML or language parser. Raw HTML code/pre/script regions, multiline quotations, YAML/frontmatter, reference-link destinations that are not recognized URL tokens, and unusual nested/escaped Markdown need explicitly extracted prose or manual review. Do not scan source code and treat findings as prose edits. Keep literal examples in supported code/quotation forms, or pass only the intended authored prose. Masking can hide prose inside indentation or quotations; zero findings only means this subset found nothing in the remaining text.

The checker does not follow links, read neighboring files, rewrite text, run commands, use a model or require an installed pstack plugin. Use existing OMC writer/reviewer separation to apply and check edits, not a new agent persona or orchestration layer.
