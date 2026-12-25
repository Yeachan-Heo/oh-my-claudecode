# Parallel plans

**Multi-repo workspaces / parallel sessions:** when several Claude sessions
in the same workspace need to run `/ultragoal` concurrently, pass either
`--plan-id <stable-id>` or `--auto-plan-id` so the plan is written to
`.omc/ultragoal/plans/{planId}/` instead of the shared single-plan path.
Without that flag, two sessions creating goals would clobber each other.
`--auto-plan-id` derives `{epochMs}-{slug}` from the brief title. Then thread
the same `--plan-id <id>` through every subsequent subcommand in that session.
Use `omc ultragoal list-plans` to enumerate available planIds when needed.
