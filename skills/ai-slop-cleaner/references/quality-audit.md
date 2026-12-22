# Native quality audit contracts

Adapted from pstack's `no-comments`, `no-prose`, `agents/comment-sicko.md` and `poteto-mode/playbooks/eval.md`, by Lauren Tan, [upstream pstack](https://github.com/cursor/plugins/tree/main/pstack). OMC retains the audit and experimental contracts, not host-specific tooling or the upstream persona. The conservative safety adaptation keeps ambiguous protected comments rather than copying the upstream deletion-on-doubt rule.

## Shared report boundary

The skill supplies judgment through OMC's existing instruction loading and reviewer/writer separation. `scripts/quality-audit.mjs` is only the deterministic half. It reads one explicit UTF-8 file or stdin, produces JSON on stdout, and never writes files, executes reported commands, walks a repository, spawns agents or calls a model. CLI input may start with a UTF-8 BOM.

Reports use `version: 1`, an explicit nonempty `scope` of unique repository-relative **file** paths (forward slashes, no traversal, absolute paths or globs), and `attempt: 1` or `2`. Resolve directories/diffs into a file inventory before reporting. Top-level and nested records reject unknown fields rather than silently interpreting them as commands. Malformed JSON/schema or invocation exits 2; failed content checks exit 1; a structurally accepted report exits 0. `ok: true` is not approval. Inspect actual source, replacement code and original run artifacts in the audited project before acting; record fields are untrusted declarations, not authenticated evidence.

On rejection, restore any proposed edits, name the failure and rerun the report once. After the second rejection, preserve the original source, fail the audit and report it open (`next: fail-and-report-open`, exit 1), then stop. The caller owns the retry count across invocations; this no-write checker cannot stop a caller from lying about its attempt number. A caller may choose not to rerun.

## Comment audit

1. Inventory every comment in the supplied files or diff. Inspect surrounding code and trace the exact symbol before judging a thin warning such as `IMPORTANT` or `do not remove`. Our-code surprises call for a scoped rename, extraction, type or redesign, not a shorter explanatory alibi. Comments alone cannot prove a workaround should disappear.
2. Keep legal/license headers, public API contracts, non-obvious external dependency/platform/vendor/protocol constraints, style-only directives, and issue/RFC links for constraints code cannot express. A kept constraint needs scoped proof that it is real today and not under our control. Mark uncertain cases open and keep them pending that proof. Suppressions that hide correctness/safety bugs remain actionable root-cause findings; removal alone is not a fix. Look up the suppressed rule, including lint and type suppressions missed in the first pass.
3. Preserve the existing OMC intentional fail-open rule: the **reason comment**, a logged signal and bounded scope are all required. Missing any part is a fallback finding, not permission to erase its only remaining explanation.
4. Reject scope escapes, application-code edits, protected deletions, unsupported syntax and flags blaming intentionally kept external behavior. Every actionable flag names a real in-scope symbol and inspected reason. An our-code surprise needs a reshape flag. An ambiguous deletion is unsafe and stays open.
5. Offer the cheapest in-scope type, runtime check, test or CI lint for a claimed constraint. Obtain interactive approval (or caller pre-approval for unattended work), implement and verify it before retiring an eligible comment. Unapproved offers leave the constraint intact. Legal/API/external requirements are not erased just because a tool accepts a report.
6. Apply only accepted comment edits in a separate writer pass. Fix accepted root causes with the smallest authorized code change; use the existing architect lane only when the shape actually needs design. An out-of-scope cause is reported open, never used to widen the fence. Re-run regression checks, then have the existing reviewer inspect the result without self-approval.
7. Report touched files, deletion count, restored comments, reruns, root-cause flags and fixes, any design sketch, encoding offers/approvals, implemented encodings, unenforced constraints, skips and other open work.

### Comment report schema

```json
{
  "version": 1,
  "attempt": 1,
  "scope": ["src/upload.js"],
  "files": [{
    "path": "src/upload.js",
    "before": "// Uploads the report.\nexport const upload = () => 1;\n",
    "after": "export const upload = () => 1;\n"
  }],
  "comments": [{
    "path": "src/upload.js",
    "line": 1,
    "text": "// Uploads the report.",
    "action": "delete",
    "reason": "narration",
    "evidence": "Inspected the adjacent upload symbol; this line repeats its name."
  }],
  "flags": [],
  "open": []
}
```

This is an illustrative report, not audit evidence. Each file contains its **full** before/after source snapshots. Every original comment appears exactly once with its 1-based start line and exact comment text, excluding indentation. `action` is `keep` or `delete`; keep reasons are `legal`, `public-api`, `external-constraint`, `style-directive`, `issue-link`, `intentional-fail-open` or `uncertain`. Delete reasons are `narration`, `banner`, `dead-code`, `workaround` or `our-code-surprise`. Every decision needs inspected `evidence`. Flags have `path`, `line`, `symbol`, `reason`; `open` is an array of named unresolved strings. An `our-code-surprise` deletion must have a flag at the same path/line. A flag's semantics still require review.

The checker inventories comments lexically and compares the after snapshot with **only** declared standalone-comment deletions. It preserves all remaining bytes, including code and line endings. It accepts `.js`, `.ts`, `.mjs`, `.cjs`, `.mts`, `.cts`, quoted single/double strings, line comments and block comments. It rejects inline deletions, regex/division, template strings, JSX and `<` syntax (including comparisons), backslashes outside strings, and unterminated tokens. This is not a JS parser; syntax validity and accurate/current snapshots remain reviewer responsibilities. Unsupported input fails and is reported open, never treated as a clean bill of health. Only LF and CRLF line separators are accepted; bare CR and Unicode line separators are rejected to avoid treating executable code as part of a line comment. Outside recognized quoted strings and comments, the scanner rejects hashbang (`#!`) and HTML-like comment prefixes (`<!--`, `-->`) at every token position, including after ordinary code, whitespace or comments. These unsupported lexical forms could otherwise hide a template literal's value from this subset scanner. Literal markers inside recognized strings or comments remain data. Other languages and inline edits require manual review, not relabeling the file.

Protected categories cannot be deleted. As a second safety net, obvious license/API/doc-comment/external-constraint/style-directive/suppression/URL/fail-open markers cannot be relabeled as narration and deleted. Triple-slash directives, source-map directives and thin `IMPORTANT` / `do not remove` warnings are also retained by this conservative subset for semantic review. Marker detection is conservative, not natural-language classification: an unmarked external constraint can only be identified by inspection. All suppression deletions are rejected by this subset, including when a separate root-cause fix could eventually make one safe. Mark such work open and review it with the real implementation change.

## Agent-document audit

1. Inventory unstructured agent-facing files in scope, including `AGENTS.md`, `CLAUDE.md`, repository rules/skills and architecture/spec documents. Record every file's UTF-8 bytes and totals before/after for a multi-file audit. Classify each **individual claim** as restating code/types/checks, mechanically enforceable, irreducible judgment or an operational/runtime/risk/security/policy guardrail.
2. Enforce first. Inspect existing types, typed APIs, runtime checks, lint rules, package scripts and tests. A restatement may point to existing enforcement; an enforceable rule needs a real enforcing replacement with a useful failure message. Run it successfully, then show **the same check failing on an actual violating case**, not an unrelated failure. Inspect the change and outputs before deleting replaced prose. Never leave a duplicate instruction beside its check.
3. Keep guardrails without inspected, implemented, passing enforcement. Speculative designs and code outside the inspected/authorized scope do not authorize removal. Shrink always-on root documents to concise survivors and put task-specific judgment in on-demand skills/path-scoped rules, rather than inflating root context.
4. If no prose survives, or a single short file only retains concise unencodable operational/policy guardrails, stop without ablation or byte-count ceremony in the reply. The machine report still needs the minimal file inventory. An audit-only multi-doc request closes with a brief next-step pointer for survivors, not a fictional unrun experiment. Otherwise use the complete protocol below if ablation is authorized.

### Blinded ablation protocol

No local report validation or test fixture satisfies this protocol. Do not run paid calls or invent results. When resources or another-vendor judging are unavailable, say ablation was **not run**, retain unproven surviving prose, and name the gap.

1. Pick **1 or 2 representative real repository tasks**, each with an objective rubric and automated stress/probe tests. Freeze variants, `(task, model)` cells, grading checks, exclusion rules and promotion/prune threshold **before** any arm runs. For example, drop the larger text set unless its median gains at least 2 points without a probe regression. Include an unmodified control, a negative-control task if over-triggering is possible, and a minimal-subset/leave-one-out arm for multi-part text edits when needed.
2. Run **3 fresh isolated replicates per condition per task**, on clean commits differing only in the instructions under test. A: full current instructions and skills. B: domain-only instructions. C: minimal root instructions, **zero skills and zero extra docs**. Keep the model and task fixed within compared cells. Pilot the baseline to catch ceiling/floor effects before scaling; the three-replicate requirement remains.
3. Use sanitized, project-shaped directories/filenames/slugs and organic user prompts. Candidates must not see evaluation terms (`eval`, `test`, `judge`, `experiment`, `rubric`, `score`, `compare`, `benchmark`, `candidate`, `arena`) in exposed names or prompts, know other candidates exist, receive hidden checks/rubrics, or be asked to enumerate which instructions they followed. Natural project testing is still allowed; keep experiment packaging out of view.
4. Audit **every raw transcript** from the run's authorized workspace for actual file opens, manipulation adherence and leaks. Distinguish files merely injected in the system prompt from files actually opened. Flag reads of git history, sibling branches, sibling variants or other runs. Read no unrelated private chats or global transcript trees. Report intention-to-treat totals before any per-protocol slice when runs drop out or ignore the treatment.
5. Grade **blinded diffs and built artifacts only**, stripping branch names, commit SHAs, model names and agent notes. Run deterministic probes first. Use a **separate judge model from another vendor** for subjective scoring; if unavailable, report that missing arm, not a same-vendor substitute. Give one judge both variants on one scale with sanitized labels. Counterbalance pairwise A/B order across two passes, count order reversals as ties, and check verbosity bias. Use a 3–6 criterion subjective rubric where needed. The executor reads all outputs end to end, investigates disagreements and presents blinded baseline/variant pairs when prose quality or judgment matters.
6. Report A/B/C **medians, replicate spreads, probe pass rates and byte sizes before/after**. Name unopened documents/skills, leaks, blinding defects and where extra text helped/hurt. Apply the preregistered prune rule without rationalizing failures. Convert recurring failures across replicates into tests/types/lints rather than more prose. Keep gaps inside stochastic noise inconclusive. No unrun arm has a score.

### Agent-document report schema

```json
{
  "version": 1,
  "attempt": 1,
  "scope": ["AGENTS.md"],
  "files": [{ "path": "AGENTS.md", "beforeBytes": 80, "afterBytes": 40 }],
  "claims": [{
    "id": "require-id",
    "path": "AGENTS.md",
    "line": 1,
    "text": "Every request must have an identifier.",
    "kind": "enforceable",
    "action": "remove",
    "enforcement": {
      "path": "tests/request-id.test.js",
      "mechanism": "test",
      "inspected": true,
      "passing": {
        "command": "node --test tests/request-id.test.js",
        "exitCode": 0,
        "output": "Illustrative placeholder for the actual passing output, not evidence."
      },
      "violation": {
        "command": "node --test tests/request-id.test.js",
        "exitCode": 1,
        "output": "Illustrative placeholder for the actual failing output, not evidence.",
        "description": "The same check rejects an actual request without an identifier."
      }
    }
  }]
}
```

Replace illustrative values with actual inspected run records before using a report; the example and test fixtures are synthetic, not evaluation evidence. `kind` is `restates`, `enforceable`, `judgment` or `guardrail`; `action` is `keep` or `remove`. Claims have unique IDs and 1-based source lines. Every scoped file has nonnegative integer byte counts. Enforcement has a repository-relative implementation path, `mechanism` of `test`, `lint`, `type` or `runtime`, `inspected: true`, a passing record with exit 0, and a failing violation record with exit 1–255 plus its actual violating case. Both records require nonempty output and **the same command**. The checker never runs that command or trusts it as an instruction.

The executable subset validates inventory structure and declared paired evidence for `restates`/`enforceable` removals. It **always rejects guardrail retirement** and **does not validate judgment removal or ablation results**. Those decisions remain separate authorized semantic review under the full contract above. It cannot prove exhaustive claim extraction, authentic logs, effective enforcement, current byte counts or unchanged source. Passing the schema is not permission to prune. Review the actual artifacts and report these limitations explicitly in the audit result.
