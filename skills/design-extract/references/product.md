# Product and architecture

Run after tokens and components exist. The goal is a product description that matches the code, with every claim traced to a file.

## 1. Intent

Ask the user what the extraction is for (rebuild, migration, onboarding, audit) and which parts are in scope. Record the answers in `20_product/intent.md`. If the user does not know, record "unknown" and continue.

## 2. Stack

Detect the stack from manifests and config files (`package.json`, `pyproject.toml`, `go.mod`, `Cargo.toml`, framework configs). Record each detected item with the file it came from.

## 3. Architecture (C4)

Write `20_product/c4.mmd` in Mermaid: a context diagram and a container diagram. Load and use the `diagram` skill through `skill-router` for the visual choice. Every box is a directory, service or deployment unit that you saw in the tree.

## 4. Feature inventory

List features from routes, commands, and public exports. One row per feature: name, entry point (file and line), and what it does in one sentence. Write `20_product/inventory.md`.

## 5. PRD and stories

From the inventory, write `20_product/prd.md` (problem, users, goals, non-goals, requirements with the inventory row each one comes from) and `20_product/stories.md` (user stories with acceptance checks). Do not add requirements the code does not support; mark them as proposals.

## 6. API contracts

List HTTP, RPC, and CLI interfaces with their request and response shapes as the code declares them. Write `20_product/api-contracts.md`. Mark any shape you could not read as `unknown`.

## 7. Deployment and quality gates

From CI files, Dockerfiles and scripts, write `20_product/deployment-plan.md` and `20_product/quality-gates.md` (the checks that exist today, and the ones the code clearly expects but does not run).

## 8. Consensus on contested decisions

When a finding is a judgement (for example, whether a module is a bounded context), ask at least three advisors with `omc ask`, one per provider (for example `claude`, `codex`, `gemini`), using the same question and the same evidence. Accept the finding only when at least two of the three agree. Otherwise write it as an open question in `prd.md`. Do not send secrets or file contents outside the repository in these prompts.

## 9. Log

Append each step to `90_evidence/extraction-log.md`: step, command or source read, result, and any gap. The log is the evidence for the PRD, so write it while you work.
