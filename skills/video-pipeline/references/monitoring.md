# Monitoring: watch the team and intervene

After the team starts, the workers run on their own. Your job is to spot stalls and bad output early, and to fix the cause, not only the symptom.

## Commands

```bash
# Waits until the team needs the leader: run in the background, then end the turn
omc team wait <team>

# Team state: workers, panes, and task counts
omc team status <team>

# Task board, machine-readable
omc team api list-tasks --input '{"team_name":"<team>"}' --json

# One task with its owner, dependencies, and result
omc team api read-task --input '{"team_name":"<team>","task_id":"<id>"}' --json

# Sends a note to one worker
omc team api send-message --input '{"team_name":"<team>","from_worker":"leader-fixed","to_worker":"worker-2"}' --text-stdin body --json <<'OMC_TEXT'
<note>
OMC_TEXT
```

Run `omc team api --help` to see the operations available in your version.

## Healthy signs

- Each task of the team moves from pending to in progress to completed.
- A worker's output files appear in `.omc/video/<slug>/` as the task description says.
- No task is retried more than once.
- The next phase starts only after every task of the previous team is completed.

## Warning signs

| Symptom | Likely cause | Action |
|---------|--------------|--------|
| A task is in progress with no new output for a long time | Worker is stuck or waiting on input | Read its pane or `read-task`; send a note with `send-message`. |
| The same task fails twice | Reproducible error: missing key, bad spec, missing binary | Read the error, fix the cause (set the variable, install the binary), then re-run. |
| Tasks stay pending | The worker of the task exited, or never started | Check `omc team status`. A task of an exited worker will not run: shut the team down and start the phase again. |
| Tasks finish in seconds with empty output | The task description was too thin | Reject the empty output: shut the team down and start a rework team with one numbered line naming the task, scene, file paths, and role file (see Reject output). |
| A renderer keeps failing on the same scene | The brief asks for something the tool cannot do | Change the brief, then start the affected phase again. Do not keep retrying the renderer. |
| No worker picks up its task | Team not started, or the worker did not claim its task | Check `omc team status`; start the phase again. |

## Interventions

### Reject output
If the worker is still running, send it a note with the exact fix: which file, which scene, what to change. If it has exited, shut the team down and start a rework team with one numbered line that names the rejected file, the scene and the role file.

### Add work mid-run
Do not add a task to a running team. Start a new team with the numbered lines of the added work once the running team has finished or been shut down.

### Stop a stuck worker
Send a note first. If the worker still does not respond, shut the team down with `omc team shutdown <team> --force` and re-start it with the remaining tasks. Use `--force` only for a stuck or active team: it skips the task-status gate, which otherwise refuses to shut down a team with active tasks. Shutdown ends every worker in the team. Use the normal `omc team shutdown <team>` once every task is completed.

### Change the brief
Stop the team (`omc team shutdown <team> --force` if a task is still active), edit `brief.md`, get the user's approval again, then start the affected phase again. Do not edit scope while workers are running.

## Finish

The video is done when:
1. Every render task has completed and passed review.
2. `output/final.mp4` exists. If `ffprobe` is installed, confirm the duration and streams match the brief.
3. The reviewer has approved, if the team has one.
4. Any platform variants the brief names exist.

Then tell the user the final path and any review notes, and run `omc team shutdown <team>`. Keep the workspace; the user may want to re-render one scene.

## Common gotchas

- **Wrong team name.** Every `omc team api` call needs the same `team_name` as the start command.
- **Missing environment variable in a worker.** Check the variable before start, with `check-requirements.mjs`, not after a worker fails.
- **Permissions on the workspace.** All workers must read and write `.omc/video/<slug>/`.
- **Hard-coded durations.** The editor reads clip durations from the output, not from the brief.
