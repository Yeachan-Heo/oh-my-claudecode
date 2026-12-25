---
name: handoff
description: Write a handoff file that carries the current session's goal, state and next step into a fresh session, on request
argument-hint: "[focus instructions]"
disable-model-invocation: true
level: 2
---

# Handoff

Use this skill when the user wants to continue the work in a new session: the context is getting long, the session is going to
be cleared, or the work moves to another session. The skill writes one file. It does not clear the session, start a new one,
or change any other file.

## What to write

Write `HANDOFF.md` in the project root (the working directory). Use exactly these sections, in this order:

1. **Goal**: what the user is trying to achieve, in one or two sentences.
2. **State**: what is done, what is verified, and what is not. Name the commands that were run and their results.
3. **Decisions**: each decision with the reason for it. A decision without a reason is not useful to the next session.
4. **Open questions**: what is unresolved, and what the default is if nobody answers.
5. **Files touched**: each path changed or read, with a few words on what changed.
6. **Next step**: the first concrete action the next session should take.
7. **User emphasis**: what the user asked to be stressed. Take it from the argument of this skill; if there is no argument, write "none".

Keep each section short and factual. Do not paste transcripts or large code blocks; reference paths and line numbers instead.

## Focus argument

If the user passed focus instructions, they go into **User emphasis** verbatim and shape what the other sections cover.

## Taking the session over

Once the file is written, tell the user there are two ways to continue:

- In this session: run `/clear`. Unless `OMC_HANDOFF=0` is set, the next session start in this same process loads `HANDOFF.md` once.
- In a new session: run `jev-session --brief HANDOFF.md` from the project root.

Claude Code does not run `/clear` on its own, so the user (or the launcher) starts the next session. The handoff is loaded once;
do not edit the takeover line that is appended to the file after it is loaded.
