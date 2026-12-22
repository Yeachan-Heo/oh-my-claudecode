---
name: teach
description: "Explain what something is, how it works, and why it has that shape. Use how and why investigations, infer the learner's baseline, and give the smallest complete explanation first. For onboarding and knowledge transfer."
aliases: []
metadata:
  credits:
    compose-how-why: pstack
    author: Lauren Tan
    url: "https://github.com/cursor/plugins/tree/main/pstack"
    port: pstack-claude
    port-author: Michael Denyer
    port-url: "https://github.com/michael-denyer/pstack-claude"
---

# Teach

Explain what the thing is, how it works, and why it has that shape. Deliver the explanation itself, not a report about preparing it. Keep this turn read-only. Do not edit code or files.

## Workflow

1. Infer the learner's baseline and purpose from the conversation. Skip what they already know and put depth where their question is.
2. Orient on the relevant code, then invoke `how` and `why` for genuine investigations. Reuse their findings instead of repeating their digging. Run independent investigations in parallel when allowed. Match their scope to the question. A narrow question can need only one of them.
3. Give the smallest complete explanation first, usually a sentence or two. Start with a plain definition, then connect it to this case. Explain the concrete mechanism and the problem it solves, not a list of functions.
4. Add depth when the learner asks. Use no mandatory quizzes, questions, prediction checks, or pacing gate. Do not require a reply before giving the explanation. In one-shot use, deliver the requested account without an interactive checkpoint.
5. Show the relevant code, diff, or existing screenshot when it explains faster than words. For three or more moving parts, build a short series of pictures with one new part at a time. Redraw the previous picture and add the next part or edge. Use a flow diagram for connections and a spatial picture for layout. Use an available visual tool only within the requested scope and permissions. A simple point needs no figure.

## Evidence and voice

- Cite code for behavior and records for reasons. Preserve `why`'s uncertainty and confidence language, including evidence, inference, guess, and missing records. Keep human rulings verbatim with attribution.
- Use plain spoken sentences, define jargon on first use, and give each concept one name. Keep each paragraph about one concept.
- Avoid stock framing labels, lectures, and walls of text. Follow the learner's lead without inventing questions they must answer.
