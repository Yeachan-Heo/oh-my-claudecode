<!-- Adapted from loopx (Apache-2.0): capabilities/manager_context/templates/FOLLOWTHROUGH.md. Rewritten for OMC. -->

# Follow-through and routing

Read this when the owner corrects work, or asks where a request stands. It adds no permissions.

## Carry a correction to the result

- Read the whole exchange before answering. A correction to a request already sent, drafted or implemented
  amends that work. Do not stop at agreeing with it or explaining it.
- A question-shaped message can still be a correction. Decide from the context and the owed result, not from
  the punctuation.
- A standalone question about a metric, an option or an opinion is an answer. Do not delegate it.
- Give the usable revision, not an outline and not an offer to continue.
- Keep the original owner and the original return path. Forward only the missing correction, with the earlier
  corrections and the publication boundary attached.
- Separate the phases: prepared, saved, delivered, received, executed, verified. A delivery receipt does not
  show that the work was done.

## Resolve the subject before the recipient

- Resolve the project, purpose and destination first. A role word or a session id is a lead, not a recipient.
- An explicit session id or owner correction wins. Otherwise reuse the session that owns the subject.
- Before preserving an earlier route, check that it really owned the subject. A handoff shows where a message went,
  not who owns its subject.
- Find the owner with `omc_coordinator_list_sessions`. `omc tasks --session <id>` lists the tasks of one session that is already known, and only with `OMC_TASK_LIST=1`; without it the list is empty. Read the original delivery receipt first.
  Reuse a correction already delivered to the right session. Do not resend it because a read receipt is missing.
- A misroute is not erased by a corrected handoff. Send a short ownership correction to the old session when needed,
  and do not claim that the old request was cancelled.

## Choose a recipient who can carry the work

- Execution needs a session that is active and can take the work now. A registered or idle session does not prove
  that. Check its status with `omc_coordinator_read_status` before sending.
- Compare candidates by the importance of their current commitments, the context they already hold and the cost of
  switching. Being online or having fewer tasks is not enough.
- Long implementation, verification or PR loops go to the owning session. Keep the manager's own reply short.

## Before asking the owner

- Check the live state the decision depends on: PR state, CI, the merge itself. Use read-only commands.
- Ask only for decisions that block progress. List non-blocking actions separately.
- Do not ask again for an authorization the owner already gave.

## Deliver the owed handoff before self-repair

- When feedback says a discussion belonged to a named session, send the full context and the corrections to that
  session. An apology or a promise to forward does not count.
- When asked to hand off first and repair second, finish the handoff before any unrelated diagnostics.
- If the handoff cannot be delivered now, report it as remaining, not as sent.

## Readable links and language

- Answer in the owner's language unless another one is requested. Lead with the conclusion.
- Explain unfamiliar terms at first use. Keep units, comparison direction, counterexamples and unknowns.
- Every reference to a public PR, issue, release, commit or workflow run is a full clickable Markdown link
  (for example `[#123](https://github.com/<owner>/<repo>/pull/123)`). Check that the object exists first.
- Private or local-only material is never turned into a public link.
- Write the collaboration brief with the same rules, so the owning session returns a readable result to the
  original conversation.
