# Plugin evals

The eval suite requires a build, so run it with `npm run eval:plugin`, which builds and then runs `claude plugin eval .`. Every run calls the model and costs API usage, so run it deliberately. It tests OMC's default configuration, because eval sessions receive only an allowlist of environment variables and the `EVAL_*` variables.
