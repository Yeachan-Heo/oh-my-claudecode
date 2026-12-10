### Session pickup

**You own the resume point. Read the prior trail, do not redo it.**

1. Locate the prior trail. Use the `recall` skill for working context from
   OMC artifacts, or the active project's local transcript under the Claude
   Code config dir's `projects/` tree. Do not glob across other projects;
   that crosses workspace boundaries and reads private chats from unrelated
   projects. Read the metadata overview and last messages first, then scan
   back for the decision points. Parse a long transcript in a subagent and
   keep the reduced timeline in the main thread (**Guard the Context Window**
   in `principles`). Pick each subagent's model tier for the job, per the
   Subagents section.
2. Reconstruct operational state. The branch and worktree, what already
   landed (`git log`, `git diff` against the base), the open todos, the
   decisions made. The prior trail is authoritative input. Resist the bias to
   re-derive it.
3. Diff done vs pending. Compare what shipped against what was planned, name
   the resume point, do not re-run the prior repro or redo completed work. A
   "let me verify from scratch" pass means you are treating the trail as
   untrustworthy when it is authoritative.
4. Route the remaining work to the matching playbook and pick the verdict:
   continue the execution, ship a finished recommendation, ratify or override
   a prior conclusion, or postmortem a failed run. The pickup playbook ends
   here. The routed playbook owns the rest.
5. Verify the inherited claims against the original goal on the real artifact
   (**Prove It Works** in `principles`). A passing prior self-report is not
   the proof.

**Reply:** where the prior agent stopped, what you inherited vs redid (ideally
nothing redone), the resume point, and the outcome.
