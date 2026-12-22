# Personas, goals and styles

Read this file when a panel is set up with `--persona`, `--goal` or `--style`. The names and texts below are the ones the runner uses; a persona name it does not list is refused by the preflight.

## Personas

Each seat with a persona gets the persona line in every prompt. A persona is advisory unless it is a veto role.

| Persona | Role | Veto |
| --- | --- | --- |
| `advisor` | The default. Gives the strongest independent answer it can support. | No |
| `verifier` | Checks each claim against the evidence. | Yes: an unsupported claim |
| `red-team` | Attacks the plan and names the failure the panel has not named. | Yes |
| `security` | Looks for security flaws, unsafe defaults and leaked secrets. | Yes: a concrete flaw |
| `legal` | Looks for licence, contract and compliance problems. | Yes: a concrete problem |
| `finance` | Looks for cost and resource problems. | Yes: a concrete problem |
| `medical` | Looks for health and safety risks. | Yes: a concrete risk |

Seats take personas in order. A seat past the last `--persona` value is an `advisor`. The chair is an advisor when one is available, so a veto role ratifies the synthesis rather than writing it.

## Ratification

After the chair writes the synthesis, every veto-role seat that gave an advice answer receives it and answers with a reason and `VERDICT: APPROVE` (ratify) or `VERDICT: REJECT` (veto). A veto-role seat with no advice answer is not asked, and a run with no chair synthesis asks no seat; each such veto-role seat is recorded with verdict `none`. A veto is written to `vetoes[]` in `summary.json` with the persona, the seat and the first line of its reason. A veto does not rewrite the synthesis; it is shown to the user, who decides at gate A.

## Goals

| Goal | Seats are asked to |
| --- | --- |
| `advice` | Give an independent answer to the task. |
| `decision` | Recommend one option, name its main risk and say what would change its mind. |
| `plan` | Propose an ordered plan with the first step and how to check it. |
| `review` | Review the evidence for defects, missing cases and unsupported claims. |

## Styles

| Style | Shape of the advice |
| --- | --- |
| `quick` | Brief and direct; the single strongest reason. |
| `thorough` | The trade-offs and the evidence on each side. |
| `adversarial` | Attacks the weakest assumptions in the other answers. |
| `collaborative` | Builds on the strongest points of the other answers and says where it agrees. |

## Depth and quorum

| Depth | Phases | Quorum (valid answers) |
| --- | --- | --- |
| `quick` | advice, chair | 1 |
| `standard` | advice, critique, chair | 2 |
| `deep` | advice, critique, revision, chair | 2 |

Ratification follows the chair at every depth when a veto role is seated.

Losing quorum after advice stops the run; the advice files stay in the run directory and no chair is asked.
