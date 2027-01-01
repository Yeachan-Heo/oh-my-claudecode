<!--
Adapted from hermes-agent, optional-skills/research/llm-wiki/references/typed-graph.md
(MIT License, Copyright (c) 2025 Nous Research). Tool names and paths changed for OMC.
-->

# Typed Graph Mode (opt-in)

Read this only when the user explicitly asks for graph-shaped work on the wiki: typed relations ("who ACQUIRED whom"), multi-hop questions ("who worked with X on projects using Y"), merging duplicate entities ("SEU" and "Southeast University" are one page), or event timelines. Ordinary ingest, query and lint stay as SKILL.md describes. Nothing here runs automatically. A wiki whose `.omc/wiki/SCHEMA.md` has no `## Relations` section is not in graph mode.

Graph mode needs the MCP server started with `OMC_WIKI_GRAPH=1`. Without it the graph tools are not listed and `wiki_ingest` takes no `relations`.

## Ground rules

- **Opt-in per wiki.** Graph mode is on only after the user approves a `## Relations` section in `SCHEMA.md`. Never add it on your own initiative.
- **Additive.** Typed relations live in the `relations` frontmatter field. Existing `[[wikilinks]]`, page bodies and tags are untouched.
- **Merges need approval.** `wiki_merge` only proposes pairs. Merge a pair only when the user approved it, and then with `wiki_merge` `op: "apply"` (needs wiki history: `OMC_WIKI_HISTORY=1`, or `OMC_MEMORY=1` while `OMC_WIKI_HISTORY` is unset), never by hand.
- **No retrofit sweeps.** Do not back-fill `relations` across an existing wiki unless the user asks for that scope.

## 1. Scope test

Before proposing graph mode, check that a graph beats the plain wiki. It pays off when questions are multi-hop, when the same entities recur across many sources, or when the relationships are the data. If the user's questions are single-page lookups, say so and stop.

## 2. Relations schema

Start from 5-10 **competency questions**: the questions the graph must answer. Keep them in your notes; no tool reads them. Then propose this section for `SCHEMA.md`:

```markdown
## Relations

| Relation | From (tag) | To (tag) | Notes |
|---|---|---|---|
| CONTRIBUTED_TO | person | service | |
| AFFECTED | incident | service | attrs: severity |
```

Rules:
- Before you create `SCHEMA.md`, check `wiki_list` for a page saved as `schema.md` (a page titled "Schema" saved before this version keeps that name). On macOS and Windows that name is the same file as `SCHEMA.md`, so creating `SCHEMA.md` overwrites the page, and the page then disappears from `wiki_list`. If such a page exists, ask the user to rename it first, and create `SCHEMA.md` only after the user has.
- Precise verb names (`ACQUIRED`, `CITES`, `DEPENDS_ON`), never `RELATED_TO`. Names are uppercase; the tool drops other rows.
- Every relation has a domain and a range: tags that the pages carry.
- Start minimal (10-30 relations). Walk each competency question through the table. A question you cannot path through means a missing relation.
- If one relation keeps needing a qualifier (`role: author | editor`), split it in two.
- Recurring relations that do not fit stay out of the table: name them to the user and let the user promote them, never force them into a wrong type.

## 3. Typed relations on pages

Record relations with the `relations` argument of `wiki_ingest`:

```
wiki_ingest(title="Acme", content="Acme completed its acquisition of Target Co. on 3 March.", tags=["org"], category="reference", sources=["file:raw/articles/acme-news-2026.md"], relations=[{"rel": "ACQUIRED", "to": "target-co", "evidence": "Acme completed its acquisition of Target Co. on 3 March", "since": "2026-03-03", "confidence": "high"}])
```

- The tool checks each relation and rejects it with a reason; the page is still saved. A relation is rejected when its type is not in the table, when the subject lacks the From tag, when the target page does not exist or lacks the To tag, when source or evidence is missing, or when the evidence quote is not in the content.
- Evidence must assert the relation. Co-occurrence is not a relation ("Musk discussed Twitter" is not `OWNS`). No evidence quote, no relation.
- Still add the plain `[[wikilink]]` in the body; relations are metadata on top.
- Conflicting facts: keep both with `since` and `source`. The graph records the change instead of overwriting it.

## 4. Quality gate

After the first graph-mode ingest, and for each new source type, call `wiki_relation_audit` without verdicts. It returns up to 50 relations with their evidence quotes. Judge each one: is the entity real and correctly tagged, and does the sentence state the relation? Call again with `verdicts` (one `{id, correct}` per sampled id). The tool records precision in `log.md` and warns below 90%. Below target, fix the extraction, remove the bad relations, and audit again: bad precision poisons every query.

## 5. Alias merging

Duplicates are the main reason graphs give confidently wrong answers. Run this as an explicit operation, not on every ingest.

1. `wiki_merge` with `op: "propose"` lists pairs that share a tag and a name key (same name, an alias equal to a name, or a short alias that is a subsequence of a name), with shared neighbours as evidence. Each pair has evidence and a confidence. Aliases are page frontmatter, and no tool writes them: `wiki_ingest` and `wiki_add` take no `aliases` argument. To give a page an alias, add a line such as `aliases: ["SEU", "Southeast University"]` to its frontmatter by hand, only on pages the user named, and tell the user.
2. Show the user the pairs with their evidence. Never apply a pair the user did not approve.
3. `wiki_merge` with `op: "apply"` refuses without an approved pair and without wiki history (`OMC_WIKI_HISTORY=1`, or `OMC_MEMORY=1` while `OMC_WIKI_HISTORY` is unset). With the switch on, it merges each approved pair: the first page stays, the second is archived, and the receipt can be undone with `wiki_lifecycle` `undo`, which writes the earlier content back as a new version with a higher `revision`. Report the receipt id to the user. If apply refuses because the switch is off, tell the user the pair is approved and that the merge needs wiki history (`OMC_WIKI_HISTORY=1`, or `OMC_MEMORY=1` while `OMC_WIKI_HISTORY` is unset); do not merge the pages by hand, since that leaves no receipt to undo.

## 6. Graph queries

Use `wiki_graph` instead of building edge tables by hand. Each call builds the graph from the live pages.

- `neighbors` and `backlinks` (relations and `[[links]]`) for one page.
- `traverse` with `hops` 1 or 2. Past two hops results turn to noise, so the tool refuses more.
- `path` between two pages, up to two hops.
- `timeline` lists relations by `since`, oldest first.
- `communities` gives connected components over relations. It does not run Louvain.
- `export` with `format` json, graphml or jsonld.

A relation whose evidence quote is gone from its page is hidden. Pass `includeStale: true` to see it anyway. Results are cut at 4 KB, at a line break, except `export`: `export` writes the whole graph to `.omc/wiki/graph.<format>` and returns that path. Read the file for the full document.

Answer multi-hop questions from the path, citing each hop's page and source: "[[a]] ACQUIRED [[b]] (raw/articles/x.md)". File substantial answers to `queries/` as usual.

## 7. Extra lint checks (graph mode only)

`wiki_lint` adds, in graph mode:
- `relation-invalid`: a relation whose type, tags, target, or source and evidence break the schema
- `relation-dead`: the evidence quote is no longer in the subject page
- `alias-shared`: two pages with the same alias. Report it; never merge automatically
- `relation-vocab-drift`: `.omc/wiki/ontology.json` `relation_types` differs from the table

## Pitfalls

- Turning graph mode on for a user who asked one lookup question.
- Writing `relations` on pages the user did not ask to touch.
- Auto-merging. Merges are always proposed first.
- Vague relation names; they make every later query ambiguous.
- Storing relations without evidence; you can neither audit nor merge them later.

## Credits

Adapted from the hermes-agent reference named in the comment at the top of this file. That file credits [codejunkie99/graph-engineering](https://github.com/codejunkie99/graph-engineering) (MIT License, Copyright (c) 2026 codejunkie99), itself distilled from Southeast University's graduate Knowledge Graph course ([npubird/KnowledgeGraphCourse](https://github.com/npubird/KnowledgeGraphCourse), Prof. Peng Wang).
