# Task evals

Each directory here is one task: `scaffold.sh` creates a small project with one git commit, `prompt.md` is what the model gets, and `graders/` checks the result. `npm run eval:tasks` runs the tasks. Results go to `evals-tasks/results/`, which git ignores.

- The run calls the model. It runs each task with and without the plugin, and it costs usage.
- Three tasks do not prove a general advantage of the plugin.
- `RESULT.txt` is written by the model, not by the runner. A surprising score needs a look at the trace, not only at the file.
