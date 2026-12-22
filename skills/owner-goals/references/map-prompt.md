# Map the owner's prompts

You read the owner's own prompts and write a map of what they asked for. You do not write code, change files outside the two
outputs, or judge the work the prompts describe.

## Input

Paths are relative to the project root the skill gives you (the root printed by `save-goals.mjs` with no arguments). The store is
`.omc/owner-goals/` under that root.

- `.omc/owner-goals/prompts/owner-prompts.md`: the owner's prompts, oldest first. Each prompt starts with a header `## YYYY-MM-DD HH:MM · tool · project`.
- With an incremental update, `.omc/owner-goals/prompts/new-owner-prompts.md` holds only the new prompts. Read
  `.omc/owner-goals/owner-goals.json` for the positions already saved, and do not repeat a position that is already saved with the same meaning.
  The save keeps the status of every saved position you do not repeat.
- `.omc/owner-goals/dismissed-rules.json` (when it exists) lists rules the owner dismissed, each as `{"id", "text"}`. Do not propose a rule
  that says the same thing as the `text` of one of them. The save step removes a dismissed rule by its id only, so a reworded rule with a
  new id is not removed: when you are unsure, leave the rule out.

## Output 1: `.omc/owner-goals/owner-map.md`

For each prompt you used, one line per item, with the quote copied word for word and the marker of its minute in `MM-DD HH:MM`
form (for example `09-14 10:32`). Group the lines under the three kinds. Keep the owner's words: no paraphrase inside quotes.

## Output 2: `.omc/owner-goals/goals.json`

```json
{
  "focus_areas": [{ "text": "...", "quotes": [{ "text": "...", "at": "YYYY-MM-DD HH:MM" }] }],
  "asks": [{ "text": "...", "quotes": [{ "text": "...", "at": "YYYY-MM-DD HH:MM" }] }],
  "rules": [{ "text": "...", "quotes": [{ "text": "...", "at": "YYYY-MM-DD HH:MM" }, { "text": "...", "at": "YYYY-MM-DD HH:MM" }] }]
}
```

- `at` is the full `YYYY-MM-DD HH:MM` from the prompt header the quote was copied from. Save checks each quote against the prompt of
  that minute, so a quote that is not in that prompt is dropped.
- Every quote is a verbatim part of one prompt and at most 240 characters. Quote the owner's words, not your summary.
- A focus area and an ask need at least one quote. A rule needs 2 to 4 quotes, from different prompts when the prompts allow it.
- `text` is a short statement in the owner's language, at most about 200 characters.

## Classify each item by three tests, in this order

1. **Rule**: a standing instruction about how agents should work for this owner, in any project or in one named project: "always",
   "never", "do not", "from now on", a correction the owner repeats. A rule is never a one-off request.
2. **Request**: a concrete thing the owner asked for once: a change, a fix, a decision, a document, a question to answer. If the
   prompt names a deliverable or an outcome that can be finished, it is a request.
3. **Focus area**: a topic the owner keeps coming back to across prompts and days, with no single deliverable: a product, a
   subsystem, a recurring worry. A focus area needs at least two prompts over time.

An item that passes the first test is a rule even when it also looks like a request. When an item fails all three, leave it out.

## Rules for the output

- Do not invent a quote, a date, or a focus area the prompts do not show. If the prompts do not support an item, leave it out.
- Keep the owner's language for `text`; keep code, paths and names as typed.
- Write `.omc/owner-goals/owner-map.md` and `.omc/owner-goals/goals.json` only, at those paths. Report how many prompts you read and how many items you kept per kind.
