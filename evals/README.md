# Plugin evals

The eval suite requires a build, so run it with `npm run eval:plugin`, which builds and then runs `claude plugin eval . --allow-tools Write Edit`. The `Write` and `Edit` grant is needed by the `tdd-prompt-guard` case: without it Claude Code removes those tools from the session, the case never writes its test, and it scores 0. Every run calls the model and costs API usage, so run it deliberately. It tests OMC's default configuration, because eval sessions receive only an allowlist of environment variables and the `EVAL_*` variables.
