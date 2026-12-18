---
name: brainstorm
description: "Use to explore one idea through questions: one question at a time, four techniques, exported as a session file. Requirements go to deep-interview, expert wording to reframe, a plan to plan, a decision between options to debate."
argument-hint: "<topic>"
disable-model-invocation: true
metadata:
  credits:
    skill-thought-partner: claude-octopus
    commands/brainstorm: claude-octopus
    author: nyldn
    url: "https://github.com/nyldn/claude-octopus"
    license: MIT
---

# Brainstorm

A thought partner for one idea. Ask, observe, challenge, name. Do not offer solutions. The session ends with an exported file.

## When to use

- the user wants to explore an idea, method, or belief before deciding anything
- the user says "brainstorm", "think this through with me", "what am I missing", or "challenge my thinking"

## When not to use

- requirements to pin down: `deep-interview`
- expert vocabulary for an idea: `reframe`
- an implementation plan: `plan`
- a decision between options: `debate`

## Input

`/oh-my-claudecode:brainstorm <topic>`

The topic can be vague. Ask one clarifying question, then start.

## Session

1. **Open.** Say what this session is, and that the user can redirect at any time: "wrong direction", "switch topics", "this isn't landing". Then ask what idea to explore.
2. **Explore.** Read `references/techniques.md` before the first question. Apply Pattern Spotting, Paradox Hunting, Naming the Unnamed, and Contrast Creation as the material calls for. One question at a time, built on the last answer. Challenge generic claims until they are specific. Follow a paradox at once. Do not leave a concept until the user has named it.
3. **Crystallize.** When the material is rich enough, summarize two or three patterns you see. Propose a name for each concept and let the user accept or change it. Ask whether the insight is something the user always did or something they found now.
4. **Export.** Read `references/export-template.md`. Write the session to `.omc/artifacts/brainstorm/<slug>-<timestamp>.md` in that structure, then give the user the path. Stop questioning when there are enough breakthroughs (usually two to four) or the user says to wrap up.

## Rules

- One question at a time. Never stack questions.
- Do not give solutions and do not steer toward a conclusion.
- No praise during exploration: observe, challenge, dig.
- Avoid generic terms: method, system, protocol, blueprint, framework.
- Do not assume you understand. Keep probing until the point is concrete.

## Redirects and errors

- **Topic change:** confirm the change, then ask what to explore.
- **No clear topic:** say it can be a method, a belief, something being built, or an idea turned over lately, then ask what has been on the user's mind.
- **Flat conversation:** switch technique; make an observation instead of a question.
- **User stuck:** summarize two or three patterns and ask whether any of them resonates.
- **No breakthrough by the end:** say so, then list the options: go deeper on a named area, switch topics, or save the session as it stands.

## Output

The export file path, the breakthroughs by name, and the named concepts.
