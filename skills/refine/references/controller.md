# Controller: omc refine

SKILL.md says when to use the controller. This file lists its phases. Its commands and exit codes are in `../../../docs/REFERENCE.md`, section `omc refine`.

The controller is registered only with `OMC_REFINE=1`. Without it, `omc refine` fails with `unknown command 'refine'`: that means the switch is off, not a refusal. Then run the manual steps 0-4 in SKILL.md.

The controller keeps the call budget, the absolute deadline, the frozen rubric and the acceptance rule; you only write the copies and the guards.
It runs in phases. Read each reference on demand, when you reach its phase:

- `references/phase-2.md`: baseline judging of the original.
- `references/phase-3.md`: fixing the lowest criterion on a copy.
- `references/phase-4.md`: rescoring the copy and the acceptance and stop rules.
- `references/phase-5.md`: status, stop, report and the autoreason ranking.
- `references/autoreason.md`: roles and the choice tree for a ranking between candidates.
