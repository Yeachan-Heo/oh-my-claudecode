# Monitoring: watch the team and intervene

After the team starts, the workers run on their own. Your job is to spot stalls and bad output early, and to fix the cause, not only the symptom.

## Commands

```bash
# Team state: workers, panes, and task counts
omc team status <team>

# Task board, machine-readable
omc team api list-tasks --input '{"team_name":"<team>"}' --json

# One task with its owner, dependencies, and result
omc team api read-task --input '{"team_name":"<team>","task_id":"<id>"}' --json

# Sends a note to one worker
omc team api send-message --input '{"team_name":"<team>","from_worker":"leader-fixed","to_worker":"worker-2","body":"<note>"}' --json
```

Run `omc team api --help` to see the operations available in your version.

## Healthy signs

- Tasks move from pending to in progress to completed in dependency order.
- A worker's output files appear in `.omc/video/<slug>/` as the task description says.
- No task is retried more than once.
- Dependent tasks start once their `blocked_by` tasks complete.

## Warning signs

| Symptom | Likely cause | Action |
|---------|--------------|--------|
| A task is in progress with no new output for a long time | Worker is stuck or waiting on input | Read its pane or `read-task`; send a note with `send-message`. |
| The same task fails twice | Reproducible error: missing key, bad spec, missing binary | Read the error, fix the cause (set the variable, install the binary), then re-run. |
| Tasks stay pending | Dependency on a task that never completes, or a wrong `blocked_by` id | Check `blocked_by` with `list-tasks`; correct it with `update-task`. |
| Tasks finish in seconds with empty output | The task description was too thin | Re-create the task with the scene, file paths, and the role file path. |
| A renderer keeps failing on the same scene | The brief asks for something the tool cannot do | Change the brief, then re-create the affected tasks. Do not keep retrying the renderer. |
| No worker picks up a task | Team not started, or the task has no owner | Check `omc team status`; set `owner` when the task is created. |

## Interventions

### Reject output
1. Send the worker a note with the exact fix: which file, which scene, what to change.
2. Create a follow-up task for the same role with `blocked_by` set to the original task id, and a description that names the rejected file.

### Add a task mid-run
Create the task with `omc team api create-task` and `blocked_by` pointing at the tasks it needs. Then update the tasks that now depend on it, using `update-task` with `blocked_by`.

### Stop a stuck worker
Send a note first. If the worker still does not respond, shut the team down with `omc team shutdown <team>` and re-start it with the remaining tasks. Shutdown ends every worker in the team.

### Change the brief
Stop the team, edit `brief.md`, get the user's approval again, then re-create the affected tasks. Do not edit scope while workers are running.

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
