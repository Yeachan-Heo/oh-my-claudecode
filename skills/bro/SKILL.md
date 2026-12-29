---
name: bro
description: "Restate or simplify the last technical message or explanation in plain English or simple words, keeping every fact and detail. For 'say it plainly'."
aliases: []
metadata:
  credits:
    plain-restate: pstack
    author: Lauren Tan
    url: "https://github.com/cursor/plugins/tree/main/pstack"
    port: pstack-claude
    port-author: Michael Denyer
    port-url: "https://github.com/michael-denyer/pstack-claude"
disable-model-invocation: true
omc-on-demand: true
---

# Bro

Say the last message again, plainly.

## Rules

- Keep every fact and every number; drop every acronym the user has not
  used, every codename, and every piece of scaffolding vocabulary.
- One thought per sentence. Short sentences win.
- Name who or what each actor is the first time ("the test runner — the
  program that checks the code") and then use the plain name.
- If something in the original was wrong or overstated, say so while
  restating; plain language is not a chance to launder a claim.
- Length: however many plain sentences the facts need — terseness that
  drops content is not plainness.
