# Stream Deck control of interactive cmux sessions

## Probe status

Owner-run. The probe needs a machine with cmux and an interactive Claude Code session inside a cmux surface, so it was
not run for this change. The result below stays open until the owner records it.

Procedure for the owner, in a cmux surface that runs a Claude Code session:

1. `cmux identify` and keep its output (surface and workspace fields).
2. Send one key to that surface with the dialect that answers:
   - `cmux send-key-surface --surface "$CMUX_SURFACE_ID" --workspace "$CMUX_WORKSPACE_ID" enter`
   - if the first form is rejected as an unknown command, the legacy `cmux send-key --surface ... enter`.
3. Check that a hook sees the variables: a `PermissionRequest` hook with `deck.enabled` on writes the `CMUX_*`
   variables of its environment into `deck/<session_id>.json`. An empty `CMUX_SURFACE_ID` there means the host does not
   pass them.

Record in this file: the dialect that delivered the key, whether `--workspace` is accepted, whether `CMUX_SURFACE_ID`
is accepted by `--surface`, and whether the hook environment carries `CMUX_*`.

Until the probe is recorded, the implementation uses the default: every `CMUX_*` variable of the hook environment is
stored, the surface and workspace are passed as `--surface` and `--workspace`, and the command syntax follows the
cmux layer in `src/team/tmux-session.ts:1044-1170`. That syntax has not been checked on a live cmux.
