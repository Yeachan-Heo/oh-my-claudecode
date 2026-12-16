# Pause safely

Native owner: [cancel](../../cancel/SKILL.md). Selection returns a safe-stop recipe. It does not cancel a mode or write state on its own.

## Procedure

1. Use this recipe only for an explicit pause or stop. A request to keep going, including while the user is away, is not a pause request.
2. Reach a safe atomic boundary. Finish the current indivisible operation or back out only its owned changes. Start nothing new. Ask owned workers to stop through their existing native controller and preserve their checkpoints. Do not cancel unrelated sessions or shared workers.
3. Take no irreversible action to pause. Do not create a PR, push, discard user data, change permissions, or force-push. A prior publication grant is not a reason to publish a new checkpoint unnecessarily.
4. Preserve the owned work on disk. If the user separately authorized a checkpoint commit, stage only owned files and make one clear `wip:` commit on the current task branch. State in its body if the tree is broken. Without commit authorization, leave the edits intact and record that they are uncommitted. Never include another worker's edits or secrets.
5. Save a resume note through the existing [show-me-your-work](../../show-me-your-work/SKILL.md) trail or native task artifact location. Record intent, current atomic step, verified progress, branch and head, changed files, active processes, blockers, next command, and gotchas. Point to an existing trail instead of duplicating it. Use a host-supported durable path rather than assuming a specific temporary directory survives.
6. For an explicitly requested mode cancellation, let the native cancel workflow own state transitions and cleanup. Do not directly delete another mode's state or create a parallel pause marker. Preserve resumable evidence before cleanup.
7. Hand the resume point to [session pickup](session-pickup.md). Distinguish what is on disk from decisions still only in conversation.

## Native policy and availability

The source always commits on pause. Native Git policy requires a separate commit grant, so an uncommitted durable checkpoint is the safe default. If no writable trail location is allowed, return the exact resume information in the response and disclose that it was not persisted. Pausing does not authorize external messages, installations, paid APIs, or a new wake loop.

Return the phase, checkpoint paths, commits actually made if any, clean or dirty status, and the first resume action. This is a pause report, not completion proof.

## Source

Adapted from pstack 0.15.51, `skills/poteto-mode/playbooks/pause-safely.md`, commit `c6a1d764ee9eb0308ee099e17c04e566c76128b9`. Lauren Tan, MIT. See [Credits](../../../docs/CREDITS.md).
