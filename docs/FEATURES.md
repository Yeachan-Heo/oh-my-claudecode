# Developer API Reference

> Internal API documentation for oh-my-claudecode developers and contributors.

## Table of Contents
1. [Notepad Wisdom System](#notepad-wisdom-system)
2. [Directory Diagnostics](#directory-diagnostics)
3. [Autopilot](#autopilot)
4. [lookout](#lookout)
5. [Task List](#task-list)
6. [Team Task Escalation Marker](#team-task-escalation-marker)
7. [Provider Session Slots and the Pool Hold](#provider-session-slots-and-the-pool-hold)
8. [PR Fleet](#pr-fleet)
9. [Sandbox Snapshots and Forks](#sandbox-snapshots-and-forks)
10. [Effect Journal](#effect-journal)

---

## Notepad Wisdom System

Plan-scoped knowledge capture for agents executing tasks. Each plan gets its own notepad directory at `.omc/notepads/{plan-name}/` with four markdown files:

- **learnings.md**: Patterns, conventions, successful approaches
- **decisions.md**: Architectural choices and rationales
- **issues.md**: Problems and blockers
- **problems.md**: Technical debt and gotchas

---

## Directory Diagnostics

Project-level TypeScript/JavaScript QA enforcement using dual-strategy approach.

### Strategies

- **`tsc`**: Fast TypeScript compilation check via `tsc --noEmit`
- **`lsp`**: File-by-file Language Server Protocol diagnostics
- **`auto`**: Auto-selects best strategy (default, prefers tsc when available)

### API

```typescript
runDirectoryDiagnostics(directory: string, strategy?: DiagnosticsStrategy): Promise<DirectoryDiagnosticResult>
```

### Types

```typescript
export type DiagnosticsStrategy = 'tsc' | 'lsp' | 'auto';

export interface DirectoryDiagnosticResult {
  strategy: 'tsc' | 'lsp';
  success: boolean;
  errorCount: number;
  warningCount: number;
  diagnostics: string;
  summary: string;
}
```

### Usage Example

```typescript
import { runDirectoryDiagnostics } from '@/tools/diagnostics';

const result = await runDirectoryDiagnostics(process.cwd());

if (!result.success) {
  console.error(`Found ${result.errorCount} errors:`);
  console.error(result.diagnostics);
  process.exit(1);
}

console.log('Build quality check passed!');
```

---

## Autopilot

Autonomous execution from idea to validated working code through a 5-phase development lifecycle.

### 5-Phase Workflow

1. **Expansion** - Analyst + Architect expand idea into requirements and technical spec
2. **Planning** - Architect creates execution plan (validated by Critic)
3. **Execution** - Ralph + Ultrawork implement plan with parallel tasks
4. **QA** - build/lint/test fix cycles until all pass
5. **Validation** - Specialized architects perform functional, security, and quality reviews

### Core Types

```typescript
export type AutopilotPhase =
  | 'expansion'
  | 'planning'
  | 'execution'
  | 'qa'
  | 'validation'
  | 'complete'
  | 'failed';

export interface AutopilotState {
  active: boolean;
  phase: AutopilotPhase;
  iteration: number;
  max_iterations: number;
  originalIdea: string;

  expansion: AutopilotExpansion;
  planning: AutopilotPlanning;
  execution: AutopilotExecution;
  qa: AutopilotQA;
  validation: AutopilotValidation;

  started_at: string;
  completed_at: string | null;
  phase_durations: Record<string, number>;
  total_agents_spawned: number;
  wisdom_entries: number;
  session_id?: string;
}

export interface AutopilotConfig {
  maxIterations?: number;              // no default: the built-in limit of 20 resumptions applies; 1-19 lower it; named --workflow runs ignore it
  maxExpansionIterations?: number;     // default: 2
  maxArchitectIterations?: number;     // default: 5
  maxQaCycles?: number;                // default: 5
  maxValidationRounds?: number;        // default: 3
  parallelExecutors?: number;          // default: 5
  pauseAfterExpansion?: boolean;       // default: false
  pauseAfterPlanning?: boolean;        // default: false
  skipQa?: boolean;                    // default: false
  skipValidation?: boolean;            // default: false
  autoCommit?: boolean;                // default: false
  validationArchitects?: ValidationVerdictType[];
}
```

### State Management

```typescript
// Initialize session
initAutopilot(directory: string, idea: string, sessionId?: string, config?: Partial<AutopilotConfig>): AutopilotState

// Read/write state
readAutopilotState(directory: string): AutopilotState | null
writeAutopilotState(directory: string, state: AutopilotState): boolean
clearAutopilotState(directory: string): boolean

// Check status
isAutopilotActive(directory: string): boolean

// Phase transitions
transitionPhase(directory: string, newPhase: AutopilotPhase): AutopilotState | null
transitionRalphToUltraQA(directory: string, sessionId: string): TransitionResult
transitionUltraQAToValidation(directory: string): TransitionResult
transitionToComplete(directory: string): TransitionResult
transitionToFailed(directory: string, error: string): TransitionResult

// Update phase data
updateExpansion(directory: string, updates: Partial<AutopilotExpansion>): boolean
updatePlanning(directory: string, updates: Partial<AutopilotPlanning>): boolean
updateExecution(directory: string, updates: Partial<AutopilotExecution>): boolean
updateQA(directory: string, updates: Partial<AutopilotQA>): boolean
updateValidation(directory: string, updates: Partial<AutopilotValidation>): boolean

// Metrics
incrementAgentCount(directory: string, count?: number): boolean

// Paths
getSpecPath(directory: string): string  // .omc/autopilot/spec.md
getPlanPath(directory: string): string  // .omc/plans/autopilot-impl.md
```

### Prompt Generation

```typescript
// Phase-specific prompts
getExpansionPrompt(idea: string): string
getDirectPlanningPrompt(specPath: string): string
getExecutionPrompt(planPath: string): string
getQAPrompt(): string
getValidationPrompt(specPath: string): string

// Generic phase prompt
getPhasePrompt(phase: string, context: object): string

// Transition prompts
getTransitionPrompt(fromPhase: string, toPhase: string): string
```

### Validation Coordination

```typescript
export type ValidationVerdictType = 'functional' | 'security' | 'quality';
export type ValidationVerdict = 'APPROVED' | 'REJECTED' | 'NEEDS_FIX';

// Record verdicts
recordValidationVerdict(directory: string, type: ValidationVerdictType, verdict: ValidationVerdict, issues?: string[]): boolean

// Get status
getValidationStatus(directory: string): ValidationCoordinatorResult | null

// Control validation rounds
startValidationRound(directory: string): boolean
shouldRetryValidation(directory: string, maxRounds?: number): boolean
getIssuesToFix(directory: string): string[]

// Prompts and display
getValidationSpawnPrompt(specPath: string): string
formatValidationResults(state: AutopilotState): string
```

### Summaries

```typescript
// Generate summary
generateSummary(directory: string): AutopilotSummary | null

// Format summaries
formatSummary(summary: AutopilotSummary): string
formatCompactSummary(state: AutopilotState): string
formatFailureSummary(state: AutopilotState, error?: string): string
formatFileList(files: string[], title: string, maxFiles?: number): string
```

### Cancellation & Resume

```typescript
// Cancel and preserve progress
cancelAutopilot(directory: string): CancelResult
clearAutopilot(directory: string): CancelResult

// Resume
canResumeAutopilot(directory: string): { canResume: boolean; state?: AutopilotState; resumePhase?: string }
resumeAutopilot(directory: string): { success: boolean; message: string; state?: AutopilotState }

// Display
formatCancelMessage(result: CancelResult): string
```

### Usage Example

```typescript
import {
  initAutopilot,
  getPhasePrompt,
  readAutopilotState,
  transitionRalphToUltraQA,
  getValidationStatus,
  generateSummary,
  formatSummary
} from '@/hooks/autopilot';

// Initialize session
const idea = 'Create a REST API for todo management with authentication';
const state = initAutopilot(process.cwd(), idea, 'ses_abc123');

// Get expansion phase prompt
const prompt = getPhasePrompt('expansion', { idea });

// Monitor progress
const currentState = readAutopilotState(process.cwd());
console.log(`Phase: ${currentState?.phase}`);
console.log(`Agents spawned: ${currentState?.total_agents_spawned}`);

// Transition phases
if (currentState?.phase === 'execution' && currentState.execution.ralph_completed_at) {
  const result = transitionRalphToUltraQA(process.cwd(), 'ses_abc123');
  if (result.success) {
    console.log('Transitioned to QA phase');
  }
}

// Check validation
const validationStatus = getValidationStatus(process.cwd());
if (validationStatus?.allApproved) {
  const summary = generateSummary(process.cwd());
  if (summary) {
    console.log(formatSummary(summary));
  }
}
```

### State Persistence

All state is persisted to `.omc/state/autopilot-state.json` and includes:

- Active status and current phase
- Original user idea
- Phase-specific progress (expansion, planning, execution, qa, validation)
- Files created and modified
- Agent spawn count and metrics
- Phase duration tracking
- Session binding

---

## Egress Tunnel over SSH

An opt-in way for a remote host to reach HTTPS through this machine when its own route is unreliable. `omc egress-tunnel` runs a proxy that listens on `127.0.0.1` only, and keeps an SSH reverse forward from the remote host to that proxy. Off unless `OMC_EGRESS_TUNNEL=1` is set.

```bash
OMC_EGRESS_TUNNEL=1 omc egress-tunnel --ssh-host runtime-host --local-port 18080 --remote-port 18080
```

The command prints `export HTTPS_PROXY=http://127.0.0.1:18080` for the remote host, which then sends its HTTPS requests to its own loopback port. The ssh alias is a config alias; an alias that starts with a dash is refused before ssh runs.

The proxy accepts only `CONNECT host:443`. It resolves the host and dials only globally routable addresses, IPv4 first. Plain requests are refused, except a `GET` for `reverse-proxy-health.invalid`, which gets `204` from the proxy itself with no network access.

ssh is started with fixed options (`ExitOnForwardFailure=yes`, `BatchMode=yes`, server keep-alives). When it exits, the supervisor waits `--retry-delay` seconds and starts it again; the proxy keeps running. The proxy has no authentication. Any process on the remote host that can reach the forwarded port can send traffic out through this machine, so use the tunnel only with a remote account you trust.

`--cleanup-stale-listener` runs after an exit and ends an `sshd` or `sshd-session` process of the same user that still holds the remote port. It checks the port with `ss` (or `nc`), finds the holder with `lsof` as the remote account, and retries that lookup with `sudo -n` when the account cannot see it. It never ends another user's process. The remote host needs `lsof`; without it the cleanup exits with code 68. When the port is busy and the holder cannot be found, the log reads `busy-pid-unknown` with a hint, not `none`; end that sshd-session by hand (`sudo ss -tlnp` on the remote host shows it).

## See Also

- [CHANGELOG.md](../CHANGELOG.md) - Version history
- [ARCHITECTURE.md](./ARCHITECTURE.md) - System architecture
- [MIGRATION.md](./MIGRATION.md) - Migration guide
- [Agent Definitions](../src/agents/definitions.ts) - Agent configuration

## lookout

Pre-flight danger scan for autonomous runs. Before an unattended effort starts (graph run, autopilot, launch, a multi-agent team), lookout scans the task briefing and the workspace state and reports machine-readable findings. Advisory by design: it never blocks, never mutates, and has no skip-file backdoor.

### Core Functions

```typescript
// Scan a briefing and/or workspace; read-only by construction.
function scanLookout(options: ScanLookoutOptions): LookoutReport;

// Resolve a --brief argument ("inline text" or "@path/to/file").
function resolveBriefArg(briefArg: string): { text: string; source: LookoutReport['briefSource'] };
```

### Types

```typescript
interface LookoutFinding {
  id: string;                    // 'lookout.brief.force-op', 'lookout.ws.dirty-worktree', ...
  title: string;
  severity: 'high' | 'medium' | 'low' | 'info';
  confidence: 'high' | 'low';    // lookout only reports mechanically checkable signals
  actionable: boolean;
  evidence: string[];            // exact matched snippets / paths
  advice: string;                // usually: pair with approval gates / checkpoints
}

interface LookoutReport {
  scannedAt: string;
  repo: string | null;           // null when not inside a git repository
  briefSource: 'flag' | 'file' | 'none';
  findings: LookoutFinding[];
  summary: {
    counts: Record<LookoutSeverity, number>;
    verdict: 'clear' | 'advisory' | 'review-recommended';
  };
}

class LookoutError extends Error { exitCode: number } // exit 2 = scan error (fail closed)
```

### Usage Example

```typescript
import { scanLookout } from './features/lookout/index.js';

const report = scanLookout({ repo: process.cwd(), brief: taskBriefText });
if (report.summary.verdict === 'review-recommended') {
  // surface findings; pair the run with:
  // omc graph run --approval-mode remote --checkpoint
}
```

### Rules

- Briefing rules flag the dangerous operation itself: force operations, destructive SQL, test deletion/skipping, direct pushes to protected branches (high); secret, CI, and deployment surfaces (medium)
- Workspace rules flag tracked secret-looking files (environment templates like `.env.example` excluded) and a dirty worktree
- Design follows the retired risk-assess classifier's lessons (#3164): mechanically checkable signals only, word- and path-anchored patterns, evidence on every finding, prefer misses over alarm fatigue
- CLI: `omc lookout scan [--brief <text|@file>] [--json] [--strict]` (see REFERENCE.md)

## Chat Observer (`omc observe`)

Off unless `OMC_OBSERVER=1`. It reads chat messages and writes what they decided into the wiki of the project, one page per chat project named `<source>-<chat-slug>-<8 hex>`.

- Windows: a window is handed over after `OMC_OBSERVER_QUIET_MS` of quiet (default 10 minutes), at `OMC_OBSERVER_MAX_MSGS` lines (default 50) or `OMC_OBSERVER_MAX_AGE_MS` after its first line (default 1 hour). A silence of 4 hours starts a new conversation. At most 20 windows wait for the model: a live window that finds the queue full is refused, and one that waits more than 10 minutes is skipped; both are logged. A history read (the Slack backfill) is never refused or skipped for the queue, and a live window is written before the history reads still waiting; the windows of one chat are written in the order they were queued. For Slack, a live window the queue refused or skipped is written only after the next start, which reads it again from the last stored message.
- Names: `<omcRoot>/observer/contacts.json` maps addresses to names. A phone number without a name is written as `Phone ending 0001`.
- Chats: one-to-one chats are skipped unless `--include-direct`; `--chat <id>` (repeatable) keeps only the named chats. A chat without a known name is not written.
- Model: one `claude -p` child per window (`scripts/provider/lib/claude-child.cjs`). Secrets are masked before the model sees the text.
- Replay: `omc observe --replay <file.jsonl> --dry-run` prints the windows with no model call and no wiki write.
- iMessage (Photon): `omc observe setup imessage` checks the SDK `@photon-ai/advanced-imessage` (installed under `~/.omc/observer/imessage/`) and the credentials, then saves `~/.omc/observer/imessage/config.json` (mode 0600). Secrets come from `PHOTON_PROJECT_SECRET` or `PHOTON_IMESSAGE_TOKEN`, never from the command line; `PHOTON_PROJECT_ID` and `PHOTON_IMESSAGE_ADDRESS` may also be passed as `--project-id` and `--address`. `omc observe --source imessage` listens to the saved line.
- Slack: `omc observe slack add --name <source> --channel <id>... --dry-run` checks the bot token (`OMC_OBSERVER_SLACK_TOKEN`, `xoxb-`, read scopes only) and the channels, then prints the notice to post in each channel. Saving needs `--members-notified`; the file keeps the SHA-256 of the notice, not its text. `--backfill-days` (0 to 365, default 30) sets how far back messages and threads are read: a thread that started before that day is not read, even when it gets replies later. Private channels, direct messages and external channels are refused. `omc observe --source slack --slack-source <name>` reads the threads; the token is checked again before it starts, and each channel is checked again on every poll: one that becomes private, shared with another organisation or archived, or that the app is not in (also after the app was removed from it), is stopped until the source is restarted. The history read ends once every channel was read without an error or failed three polls in a row; a poll that delivers new messages does not count as a failure. A channel that comes back after that has its backlog read as history, which the queue limits do not apply to. When every channel is stopped, `omc observe` ends with exit code 0. The read progress is kept in `<omcRoot>/observer/slack-progress.json`; a message counts as read only once the wiki has stored its window, so a restart does not write the same notes twice. A window whose every write try failed is dropped, and its messages are read again after a restart: the notes of later windows may then be written twice, but no message is skipped. The SHA-256 saved by `slack add` covers the notice text, so a source saved before a change of that text must be added again with `--members-notified`.
- The project of a chat is kept in `<omcRoot>/observer/chats.json` from its first window, so renaming the group does not move its notes.

## Watch-PR Verdict Policy

Pure PR-readiness classification for the `babysit` skill: one function turns
a facts snapshot into a gate verdict, with all I/O owned by the caller.

### API

```ts
import { decideWatchVerdict } from './features/watch-pr/index.js';

const verdict = decideWatchVerdict(facts, { nowMs });
// verdict: { kind: 'ready'|'waiting'|'blocked'|'gone', reasons: string[],
//            proof?: { headSha } }
```

### Gates, first-match order

- closed/merged → `gone`
- conflicts, failed checks, canceled checks, requested changes, (when required) missing approval → `blocked`
- draft, unknown mergeability, pending checks, unserved no-checks window → `waiting`
- otherwise → `ready` with the head SHA as proof

### Rules

- Check states are `gh pr checks` buckets: `pass`/`fail`/`pending`/`skipping`/`cancel`; `cancel` blocks
- A first sighting of "no checks" is never readiness; the same head must show none for a 60s confirmation window
- Unknown mergeability waits at the poll interval; it is never an error
- Mechanism credit: pstack watch-pr (see docs/CREDITS.md)

## Session Pull Request Binding (`omc pr`, `OMC_SESSION_PR`)

Off unless `OMC_SESSION_PR=1`. `omc pr bind <number|#N|url>` resolves the pull request with `gh pr view` and records it in the session's state under the project (`.omc/state/sessions/<session>/pr.json`). The session is `--session`, else the first of `CLAUDE_CODE_SESSION_ID`, `CLAUDE_SESSION_ID`, `CLAUDECODE_SESSION_ID`.

- A binding is identified by repository (`host/owner/repo`, lower-cased, from the URL gh returns) and number. The same number in two repositories is two bindings.
- Every bind calls gh. An already bound pull request returns `already-bound` and the file does not change. A failed gh call writes nothing.
- `omc pr unbind <number|#N|url>` removes a binding. A bare number bound in more than one repository is refused; pass the URL.
- `omc pr list [--session id] [--pr n]` lists bindings. `omc session search <query> --pr <number>` keeps sessions bound to that number in any bound repository.
- API (`src/features/session-pr/`): `bindPullRequest`, `unbindPullRequest`, `listPullRequestBindings`, `repositoryOf(url)`.
- A `pr.json` written before the `repository` field existed is malformed: delete it and bind again.

## PR Watch (`omc pr-watch`, `OMC_PR_WATCH`)

Off unless `OMC_PR_WATCH=1`. `omc pr-watch add <pr> [--session id] [--role r]` watches a pull request for the current directory; `list` prints the records as JSON; `rm <pr>` stops watching; `daemon start|stop|status` runs the detached watcher. Records live under `pr-watch/` in the global OMC state root, one file per pull request.

- Each cycle (`OMC_PR_WATCH_CYCLE_MS`, default 60000) reads every open watched PR, at most `OMC_PR_WATCH_LIMIT` (default 30) of them. Issue and review comments are read on every page; the cursor moves only after all of them are read.
- One event per cycle lists the new comments. More than 10 comments, or a pause longer than the larger of 10 minutes and 5 cycles, make one digest: newest first, at most 6000 characters. Comments the session posted itself (recorded from gh output) are skipped.
- Pending events reach the session through the UserPromptSubmit, PostToolUse and SessionStart hooks and the Stop-hook wake `scripts/pr-watch-wake.mjs`. Only the user's own session gets them, not a subagent, a team worker or a headless run. A hook takes whole events up to 4000 bytes at a time and the rest stay pending; one event longer than that is shown shortened. A wake writes at most 600 bytes of event summaries and exits 2, at most once per session per minute. Events that do not fit stay pending for the next wake. One event longer than 600 bytes is cut and counts as delivered. A wake waits at most `OMC_PR_WATCH_WAKE_MAX_MS` (default 55 minutes).

## Decision trail

Import `defaultDecisionTrailPath`, `appendDecisionTrail` and `readDecisionTrail`
from `src/features/decision-trail/index.ts`. Resolve a lowercase kebab-case task slug with
`defaultDecisionTrailPath(slug, worktreeRoot)` to share the same
`state/decision-trail-{slug}.tsv` as `show-me-your-work` and `recall`.
Sessions using the same state root and slug share a log. Both operations
take the path and return promises. Append a `DecisionTrailEntry` as the
second argument; for corrections, set `supersedes` to the earlier row's
physical `line` number. Notes are not verification receipts.

## Verification Ledger

Durable, append-only record of verification verdicts at
`.omc/state/verification-ledger.tsv`, shared by `babysit`,
`create-verification-skill`, `create-formal-verification-skill`, and
`correct`.

### API

```ts
import { appendLedgerEntry, readLedger } from './features/verification-ledger/index.js';

await appendLedgerEntry(path, {
  ts: '2026-10-26T00:00:00Z', kind: 'fix-ci', verdict: 'unit-test-verified', evidence: 'npm test',
});
const entries = await readLedger(path);
```

### Receipts and assessment

A receipt is declared execution evidence, not authenticated execution or authorship.
Import these APIs directly from the feature entry point
`src/features/verification-ledger/index.ts` (built as
`dist/features/verification-ledger/index.js`); they are not re-exported from the package
root. `appendVerificationReceipt` validates a receipt against a current context and
appends it only when fresh; `readVerificationReceipts` reads history under the writer's
lock, includes stale receipts, and rejects malformed or conflicting receipt rows;
`assessVerificationReceipt` checks a receipt against a caller-owned policy.

```ts
import {
  appendVerificationReceipt, assessVerificationReceipt, defaultLedgerPath,
  readVerificationReceipts,
  type TrustedVerificationRequirements, type VerificationReceipt,
  type VerificationReceiptContext,
} from './features/verification-ledger/index.js';

const ledgerPath = defaultLedgerPath();
const verifiedAt = new Date().toISOString();
const startedAt = new Date(Date.parse(verifiedAt) - 5 * 60_000).toISOString();
const finishedAt = new Date(Date.parse(verifiedAt) - 60_000).toISOString();
const receipt: VerificationReceipt = {
  schemaVersion: 1,
  repositoryId: 'repo-id',
  baseSha: 'a'.repeat(40),
  headSha: 'b'.repeat(40),
  source: 'committed-head',
  authorIds: ['login-a'],
  verificationMode: 'non-author',
  verifierId: 'login-b',
  verifiedAt,
  verdict: 'unit-test-verified',
  checks: [{
    command: 'npm test', executed: true, exitCode: 0,
    startedAt, finishedAt,
    evidence: { artifact: 'artifacts/npm-test.log', sha256: 'c'.repeat(64) },
  }],
};
const context: VerificationReceiptContext = {
  repositoryId: 'repo-id',
  baseSha: 'a'.repeat(40),
  headSha: 'b'.repeat(40),
  source: 'committed-head',
  authorIds: ['login-a'],
  verificationMode: 'non-author',
  verifierId: 'login-b',
  now: verifiedAt,
  maxAgeMs: 3_600_000,
};
const requirements: TrustedVerificationRequirements = { requiredCommands: ['npm test'] };

await appendVerificationReceipt(ledgerPath, receipt, context);
const persisted = (await readVerificationReceipts(ledgerPath)).find(
  (candidate) => candidate.verifiedAt === receipt.verifiedAt && candidate.headSha === receipt.headSha,
);
if (!persisted) throw new Error('appended receipt was not found');
const assessment = assessVerificationReceipt(persisted, context, requirements);
// assessment: { accepted: true, receipt } | { accepted: false, reason, missingCommands }
```

- `VerificationReceipt` is caller-supplied data, not proof. Construction is strict:
  `schemaVersion` is `1`; `source` is `committed-head`; `baseSha` and `headSha` are
  40- or 64-character lowercase hex strings of equal length; `repositoryId`, `verifierId`,
  and artifact names are nonblank single ledger cells; `authorIds` is non-empty and
  unique; `verifiedAt` is an ISO timestamp with offset; `verdict` excludes
  `verifier-blocked` and `verifier-failed`; and `checks` contains at least one
  successful (`executed: true`, `exitCode: 0`) check whose `startedAt`/`finishedAt`
  bound precedes `verifiedAt` and whose evidence names an artifact plus a 64-character
  lowercase hex `sha256`. `self` verification requires `verifierId` to be in
  `authorIds`; `non-author` requires it to be absent.
- `VerificationReceiptContext` supplies the current repository, SHAs, authors, mode, and
  verifier, plus `now` and non-negative `maxAgeMs` for freshness. A receipt is fresh only
  when all context binding fields match, `verifiedAt` is not after `now`, and every
  check finished within `maxAgeMs` of `now`.
- `TrustedVerificationRequirements` is supplied by the caller and never taken from the
  receipt. `requiredCommands` is non-empty, exact, nonblank, and unique; command matching
  is exact. When present, `liveCommands` is non-empty and unique, must all be declared,
  and requires the receipt verdict to be `live-ui-verified`. On rejection,
  `missingCommands` lists the unmatched required (or live) commands and is empty for
  non-coverage failures.
- Rejection reasons are `invalid-receipt`, `invalid-context`, `repository-mismatch`,
  `stale-base`, `stale-head`, `authors-mismatch`, `verifier-mismatch`,
  `verification-mode-mismatch`, `future-verification`, `expired`, `invalid-policy`,
  `missing-required-checks`, `missing-live-checks` and `live-verdict-required`.
- Acceptance means the declared checks satisfy the policy. It does not authenticate the
  verifier, prove a command ran, inspect an artifact, or grant a merge.

### Verdicts

`live-ui-verified` | `unit-test-verified` | `type-check-only` |
`enforcement-verified` | `formally-verified` | `verifier-blocked` |
`verifier-failed`

### Rules

- The verdict records what was actually exercised — never stronger than the evidence
- Cells starting with a formula character are `'`-prefixed; tabs/newlines flatten; append-only, history is never rewritten
- Vocabulary credit: pstack orch ledger (see docs/CREDITS.md)

## Telegram Voice Messages

A Telegram voice message that replies to a registered session message is transcribed and passed to the session as text. An idle session's reply can be sent back as a voice note. Both switches are off by default. The reply text is turned into speech text before it is read. The voice note is spoken in `voice.voiceId` from `.omc-config.json`, or in the engine default.

### Variables

| Variable | Default | Behavior |
|----------|---------|----------|
| `OMC_VOICE_LANG` | `en` | Language of the voice note text (`en` or `pl`), and the `language` sent to `OMC_VOICE_STT_URL` when no language is passed. |
| `OMC_VOICE_TELEGRAM` | off | `1` transcribes Telegram voice messages and audio files that reply to a registered session message and injects the text as `[voice] <text>`. Needs reply listening (`OMC_REPLY_ENABLED`), `ffmpeg` and a speech recognizer (`OMC_VOICE_STT_CMD` or `OMC_VOICE_STT_URL`). Messages over 120 seconds or 20 MB are dropped; a recognizer that takes over 60 seconds is abandoned. |
| `OMC_VOICE_TELEGRAM_REPLY` | off | `1` sends a `session-idle` reply as a Telegram voice note (OGG/Opus, replying to the text message) when the last voice message was delivered to this session within the previous 10 minutes. The voice note goes to the chat and bot of the `session-idle` Telegram config, only when that config is enabled. Needs `ffmpeg` and a file engine (`OMC_VOICE_TTS_WAV_CMD` or the platform default); without `ffmpeg` nothing is sent by voice, and the reason is written to `reply-listener.log` in the state directory. The voice note reads the same reply text as the text message, so it also needs `OMC_NOTIFY_LAST_REPLY=1`. `OMC_VOICE_REWRITE` applies to that reply text too. |
| `OMC_VOICE_STT_CMD` | none | Argv template with `{audio_path}`; prints the text on stdout. |
| `OMC_VOICE_STT_URL` | none | OpenAI-compatible `/v1/audio/transcriptions` endpoint. Must be `https://`, or `http://` only for `localhost`, `127.0.0.1` or `::1`; any other URL is refused before a request is sent. The response is read up to 256 KiB. |
| `OMC_VOICE_STT_KEY` | none | Bearer token for `OMC_VOICE_STT_URL`. Never printed. |
| `OMC_VOICE_TTS_WAV_CMD` | off; unset, the platform file form (`say -o` on macOS, `espeak-ng -w` on Linux) | Argv template that writes a WAV file, for Telegram voice notes only, with `{text_path}`, `{audio_path}` (the file to write) and `{voice}`; run without a shell. It must contain `{audio_path}`. |
| `OMC_VOICE_REWRITE` | deterministic | `model` rewrites the reply with `claude -p --model haiku`; any failure or 8 seconds falls back to the deterministic text. |

The file engine runs without `OMC_*` variables and without credential variables: any name with `KEY`, `TOKEN`, `SECRET`, `PASSWORD` or `CREDENTIALS` as an underscore-delimited segment (`*_API_KEY`, `*_TOKEN`, `AWS_SECRET_ACCESS_KEY`, `AWS_ACCESS_KEY_ID`).

### Implementation

- Modules: `src/notifications/telegram-voice.ts`, `src/notifications/reply-listener.ts`, `src/voice/` (`speech-text.ts`, `stt.ts`, `tts.ts`, `config.ts`).
- The `model` variant of `OMC_VOICE_REWRITE` runs `claude` with no tools, no settings, no MCP servers, in an empty directory (on Windows through `cmd.exe`, so a `claude.cmd` shim can start), and kills its whole process group on timeout or on an over-long reply.
- Needs `ffmpeg` and a built `dist/`.

## Meetings

Off by default. A meeting keeps a transcript of spoken lines and running notes, and can be joined from the terminal or from Discord. Everything needs `OMC_MEETINGS=1`.

### Switches

- `OMC_MEETINGS=1`: turns the meetings commands on. The `meetings` MCP tool is registered only with this switch and with `OMC_ENABLE_TOOLS` naming `meetings`.
- `OMC_DISCORD_VOICE=1` (with `OMC_MEETINGS=1`): starts the Discord voice channel with the bot token of the notification config. Nothing of the Discord libraries loads with either switch unset. The channel runs only inside the reply listener daemon, so it needs replies enabled (`OMC_REPLY_ENABLED=true`, or `enabled` in the notification config file) and tmux or Herdr; without them nothing starts. A daemon that is already running does not read new switches, so restart it after you change them. Speech recognition needs `OMC_VOICE_STT_CMD` or `OMC_VOICE_STT_URL` (see [Speech recognition](#speech-recognition)): without one, each utterance is lost. Errors of the channel go to the daemon log (`reply-listener.log`). Each voice connection gets its own meeting id, which `/vc join` and `/vc status` report and the daemon log records; `omc meet transcript list` lists the meetings, and `omc meet transcript status <id>` shows the lines of one.
- `OMC_DISCORD_VOICE_CHANNELS`: comma-separated Discord channel ids the bot may join. Unset means none.
- `OMC_DISCORD_VOICE_FOLLOW`: comma-separated Discord user ids whose speech is transcribed. Unset means none.
- `OMC_DISCORD_VOICE_AUTOJOIN=1`: joins an allowed channel when a followed user enters it. Off unless set.

The libraries of these two features (`@discordjs/ws`, `@discordjs/rest`, `@discordjs/voice`, `opusscript` and `playwright`) are not part of the default install. Install them into the OMC package directory before you turn the switches on; without them the feature fails when it starts with a module-not-found or "not installed" error. `@discordjs/voice` needs Node 22.12 or newer: install it with `npm install @discordjs/voice@0.19.2` in the OMC package directory.

### Speech recognition

The Discord voice channel turns each utterance into text with a recognizer you configure. When both are set, `OMC_VOICE_STT_CMD` is used.

| Variable | Default | Behavior |
|----------|---------|----------|
| `OMC_VOICE_STT_CMD` | none | Argv template with `{audio_path}`; prints the text on stdout. Run without a shell, without `OMC_*` and credential variables. |
| `OMC_VOICE_STT_URL` | none | OpenAI-compatible `/v1/audio/transcriptions` endpoint. Must be `https://`, or `http://` only for `localhost`, `127.0.0.1` or `::1`; any other URL is refused before a request is sent. The response is read up to 256 KiB. |
| `OMC_VOICE_STT_KEY` | none | Bearer token for `OMC_VOICE_STT_URL`. Never printed. |
| `OMC_VOICE_LANG` | `en` | Language sent to the `OMC_VOICE_STT_URL` endpoint. |

### Commands

- `omc meet transcript start <id> [--notes-interval <minutes>]`: records the meeting and writes notes every interval (5 minutes by default) until stopped.
- `omc meet transcript add <id> <speaker> <text...>`: appends one spoken line.
- `omc meet transcript list`: the meetings with a transcript, newest first, each running or ended. A Discord voice meeting is ended when its connection leaves or is dropped, after the lines queued before that are written. Stopping the daemon ends it at once instead and drops the lines not yet recognised; the log counts them.
- `omc meet transcript status <id>`: the number of lines and whether the meeting ended.
- `omc meet transcript stop <id>`: ends the meeting. A last notes pass runs, and no more lines are accepted.
- `omc meet join <provider> <url> --name <name> [--mic on|off]`: joins a Teams or Zoom meeting as a guest in the browser profile. The flow stops at a login, a verification code, a passcode, a CAPTCHA or an admission by the organiser and reports it for the person to handle.
- `omc meet slack-huddle <url>`: joins a Slack huddle in the browser profile of a dedicated account, with the microphone muted.
- In Discord, `/vc join`, `/vc leave` and `/vc status` act on the voice channel of the server. Only the users in the Discord allow-list of the notification config may run them.

### Where the data is

Transcripts, notes and the browser profiles (with their logins) are in `<config dir>/.omc/meetings`. The directory is created owner-only (mode 0700) and the transcript files are written owner-only (0600). Nothing deletes them: remove the files of a meeting by hand when they are no longer needed.

## Jev Model Routing: Named Models

Optional switch for the active `model-routing` point (`OMC_JEV=model-routing:active`). By default Jev is asked only about Task/Agent calls whose model is `haiku`, `sonnet` or `opus`.

### Variables

| Variable | Default | Behavior |
|----------|---------|----------|
| `OMC_JEV_MODEL_ROUTING_NAMED_MODELS` | unset | Set to `1` or `true` to ask about calls whose model (the call's own, an `agents.<name>.model` override, or the `model:` of a plugin, project or user agent definition) is none of `haiku`, `sonnet` or `opus`, such as `fable` or a model of another provider. Where the provider is not Claude, or `forceInherit` is on, the named model stays unless the provider maps the tier Jev picks natively; only the effort is set then. |

### Implementation

- Script: `scripts/pre-tool-enforcer.mjs` (`recordModelRoutingShadow`)
- See [Model routing: what Jev sees and which calls are asked](JEV.md#model-routing-what-jev-sees-and-which-calls-are-asked) for the full behavior and the provider check

## Knowledge Work Context

`omc km on|off|auto|status` stores the work context of a project (`<omc root>/state/work-context.json`): dev, knowledge or auto. The keyword hook adds a short note for document work (research, writing, analysis) only when the switch is on. The switch is off by default and is set in the `env` block of `settings.json`:

```json
{ "env": { "OMC_KNOWLEDGE_MODE": "1" } }
```

| Variable | Default | Behavior |
|----------|---------|----------|
| `OMC_KNOWLEDGE_MODE` | unset | Set to `1`; only this value turns the switch on, `true` does not. While it is unset, the hook reads neither the stored mode nor the project files and adds no note. While it is set, the hook reads the stored mode and, when the prompt terms do not decide, lists the project's files (at most 500, two directory levels, dot directories and `node_modules` skipped) to choose between code and document work. |

The note is a fixed block of at most 520 bytes. It names the agent roles to use for document work and asks for sources. It is given once per session, and again after a confident dev reading in that session. `omc km status` prints the stored mode and whether the switch is on.

## Whats-New Decision Ledger

`omc whats-new` lists switches that wait for a decision and records the answer for each one. The public API lives in `src/features/whats-new/index.ts` (types in `types.ts`, the manifest constant in `constants.ts`). The session-start notice is opt-in through `OMC_WHATS_NEW_NOTICE=1` and goes through the shipped notifications module (`src/notifications/index.ts` exports an async `whatsNewNotice` wrapper that checks the switch before lazily loading this feature, so notifications stay importable without node_modules).

### API

- `WHATS_NEW_MANIFEST` (`src/features/whats-new/constants.ts`): required switches, each with `id`, the `env` name and `value` written to settings, `since`, `summary`, `decision` and optional `requires`.
- `ledgerPath()`, `readLedger(path)`, `writeLedger(path, ledger)` (`ledger.ts`): the ledger at `<global OMC state root>/features-ledger.json` holds `seenVersion` and `answered` per switch id (`on`, `off`, `later`). A missing ledger reads as version `0.0.0` with no answers; a malformed ledger throws instead of reading as empty. The persisted shape is checked with a Zod schema.
- `buildWhatsNewReport({ manifest, ledger, currentVersion, requirementMet })` (`report.ts`): returns `offer` (required switches not answered `on`/`off`, with `new` when `since` is newer than `seenVersion`) and `blocked` (a `requires` check is missing). `defaultRequirementMet(requirement)` resolves `telegram-token` from the effective reply credentials (`getReplyListenerPlatformConfig`, top-level or event-level Telegram config).
- `writeSwitchToUserSettings(entry, { force })` (`record.ts`): writes `env[entry.env] = entry.value` to the user's `settings.json` through `scripts/settings-merge.mjs`, keeping the first pre-change copy as `settings.json.bak`. A different existing value throws `SwitchConflictError` unless `force` is true.
- `whatsNewNotice()` (`notice.ts`): returns `''` while `OMC_WHATS_NEW_NOTICE` is not `1` (reading no ledger), otherwise returns a one-line count of offered switches or `''` when none wait; a malformed ledger throws to the caller.
- `whatsNewList({ json })` and `whatsNewRecord({ id, decision, force })` (`src/cli/commands/whats-new.ts`): CLI handlers for `omc whats-new [--json]` and `omc whats-new record <id> on|off|later [--force]`. Recording takes the ledger file lock across the ledger read, settings write and ledger write so concurrent sessions cannot lose an answer.

### Feature panel (`omc features`)

`omc features` shows the switchable features of `src/features/feature-panel/registry.ts`: each one's state, what it changes, what it needs, and a diagnosis. In an interactive terminal it opens a screen; otherwise it prints the same text as `omc features list`. The `features` skill uses these commands to answer what OMC can do and why a feature does not work.

| Command | What it does |
|---------|--------------|
| `omc features list [--json] [--group <id>] [--on]` | Lists the features with their state: `on`, `off`, `not set` (the code default applies; the text list gives it in brackets) or `other` (a value the registry does not know). A feature that is on but lacks something it needs is marked as such. `--group` shows one group, `--on` only the switched-on features. `--json` prints `id`, `title`, `state`, `effective` (the state with the default counted in: `on`, `off`, `depends` or `custom`) and `missing` only. |
| `omc features show <id> [--json]` | Everything about one feature: where its state comes from, its modes, its effects, its guide (what it does, when it helps, what changes once it is on, and the features it works with) when the guides have one, the bundles it is in, the features it gets in the way of, what is missing, when it takes effect, its documentation and its sub-switches. `--json` leaves out the internal `revision`; it adds `guide` (null when there is none), `bundle` and `conflicts`, and a `description` on each setting that has one. |
| `omc features enable <id> [--mode <value>] [--force]` | Shows the effects first, then writes the switch. `--mode` picks one of the feature's modes; without it the mode that `settings.json` already holds stays. `--force` replaces a value the registry does not know. |
| `omc features disable <id> [--force]` | Shows the effects first, then writes the switch that turns the feature off. `--force` as for `enable`. |
| `omc features reset <id> [--force]` | Removes the feature's switch, so the code default applies. Not every feature has a reset. |
| `omc features set <id> <name> <on\|off\|mode> [--force]` | Sets a sub-switch of a feature. |
| `omc features unset <id> <name> [--force]` | Removes a sub-switch of a feature. |
| `omc features doctor [<id>] [--json]` | Diagnoses the switched-on features, or only `<id>` when it is given. Without `<id>`, a missing need of a feature that is on only by default is `unknown`, not a problem. |

Exit codes: 0 when the change was made or was already set; 2 for an unknown id, group, mode or value, or a refused change; 1 for an unreadable user settings file, a failed or skipped change, or a doctor problem.

**Bundles (`omc features bundle`).** A bundle is a named set of features that work together. `bundle show <id>` tells what it does, its parts and add-ons, the features it uses and the features that get in its way. A bundle has these kinds of place:

- core: a feature the bundle is built around; enabling the bundle turns it on, and there is no route to choose;
- route: one feature of a choice. `pick` `one` takes exactly one route, `any` takes one or more, and `all` means that every feature of the choice is needed;
- part: a feature the bundle turns on with it, unless it starts off; one that starts off stays off until you name it with `--with <id>`. Leave a part out with `--without <id>`. A part or add-on that you turned off yourself, or that misses something it needs, stays off, and the plan says why;
- add-on: an extra feature, turned on and left out the same way as a part;
- uses: a feature, or one of several with `anyOf`, that the bundle needs. Enabling the bundle turns it on; disabling the bundle leaves it as it is.

| Command | What it does |
|---------|--------------|
| `omc features bundle list [--group <id>] [--json]` | Lists the bundles with their state. Without `--group` the list starts with the bundles to start with. |
| `omc features bundle show <id> [--json]` | Shows the bundle: its guide, its places with their missing parts, its routes and its conflicts. |
| `omc features bundle enable <id> [--pick <id>] [--with <id>] [--without <id>]` | Plans turning the bundle on. Saves nothing without `--yes`. |
| `omc features bundle disable <id> [--also <id>]` | Plans turning the bundle off. `--also` turns off a feature that the plan keeps. Saves nothing without `--yes`. |
| `--yes`, `--plan <code>`, `--allow <kind>`, `--json` | On `enable` and `disable`. |

A command without `--yes` prints the plan (what changes, what is left as it is, what is set by hand, the questions and the warnings) and saves nothing. `--yes` prints the same plan and then saves it. The switches of `settings.json` go in one write: when that write fails, the commands of the plan are skipped, while the changes of the user's config files are still tried. A switch that runs a command gets its own result line after the write, and a failure there does not undo the switches already written. `--plan <code>` names the plan that you read: the code is a short hash of the plan's content, and when the plan now differs, the command refuses and prints the new plan. Use the code from the plan you read. `--allow` agrees to a kind of consent: `costs-money` for a switch that costs money, `removes-protection` for a change that takes away a protection. A save that needs a kind you did not agree to is refused and names the `--allow` to add. The plan's warnings (two features that get in each other's way) never block a save.

States of a bundle: `on` (every place it needs is on, and nothing blocks), `partly N of M` (some places are on), `setup` (a switch is on, but a part it needs is missing or holds a value the panel does not know), `hand` (its places are set by hand, so the panel cannot switch them), `off` (nothing is on).

Exit codes of `bundle`: 0 for a printed plan, a save, or a plan with nothing to change. 2 for an unknown bundle, group, route, `--allow` kind or feature; for a bundle that needs a route with `--pick`; for an invalid `--pick` or `--without`; for a `--plan` code that is not the current plan; for a consent kind you did not agree to; and for a save where every change was refused. 1 for a settings file that cannot be read or written, for a change that failed or was skipped, and for a command the parser does not know, such as `omc features bundle remove`.

What disabling a bundle does not take away by itself. The plan turns off every switched-on core feature, route, part and add-on of the bundle, including one you turned on separately. A feature in `uses` stays on: disabling the bundle leaves it as it is. It leaves alone: a feature that another switched-on feature or bundle still uses (`<title> uses it`); a feature whose turning off removes a protection, unless you name it with `--also` and agree to `removes-protection`; a value that the panel does not know; a switch that the project's file or the shell sets, with a note that says where to change it; and any value that is not a switch, such as a token, a chat id, an address or a key in a config file, which the panel never writes. A feature whose default is on goes back to that default and stays on. Undo is printed after each save as a list of commands that put each switch back as it was.

Inside a Claude Code session, a bundle command uses the settings file and not a value that the shell sets differently. A session that started before the change still holds the old value; start a new session, and if your shell sets the switch, change it in the shell.

**The bundle `project-memory` (Project memory).** It has one core feature, `memory`, whose switch is `OMC_MEMORY`. It is off by default and is the starter at place 6. It replaces the bundles `project-recall` and `decision-memory`; an update changes no switch, and the plan shows the differences before anything is saved.

- Turn it on: `omc features enable memory`, or `omc features bundle enable project-memory --yes`. Run `omc memory review` first to approve what waits, then start a new session.
- What you get: Claude can save a decision with its date, find it, correct it and undo a change (`memory_save`, `memory_entry` and `recall_search`). With each message, OMC looks for matching saved pages on this computer. Approved pages give Claude their text; others give only titles. This last part needs the OMC plugin.
- What is written to disk: the decisions and their earlier versions in `.omc/wiki` in the project, and a search index with a copy of their text in `.omc/state/index`. The index also holds the text of the project notes, the notepad and the notes of Claude Code. A decision for all projects goes to `~/.omc/global-memory/wiki`, and only when that is asked for. `OMC_STATE_DIR` and `OMC_HOME` change these places.
- What leaves the computer: nothing by default. Text is sent only when you set up a search service (`OMC_EMBED_URL`) or an outside memory service.
- Turn it off: `omc features bundle disable project-memory`, then start a new session. The plan it prints lists what it turns off and what it leaves as it is; off-record stays on unless you name it with `--also` and agree to `removes-protection`, and a switch that your project file or shell sets stays as it is. The files stay, and a replaced decision does not come back as the current one.

The switches that `OMC_MEMORY=1` turns on are listed in [TOOLS.md](TOOLS.md#memory-switches).

**Doctor.** It checks the settings and config files it reads, the value of each switch and where that value comes from, the hook kill switches and the hook file, the required programs and their versions, the keys, the features a feature needs, and the system. It changes nothing and makes no network call. A program it starts has a 3 s limit; no answer is reported as `unknown`. When a value that a command needs is set only in `settings.json`, doctor asks you to set it in the shell and does not print it.

**Screen.** Keys: arrows or `j`/`k` move, `Tab` goes to the next group, `Enter` opens the details (which hold the sub-switches), `Space` changes a switch, `/` searches by id, title, description and search names, `d` runs doctor, `s` opens the review of the waiting changes, and `y` saves them after you have read them, `?` shows help, `Esc` goes back, `q` or `Ctrl+C` quits. The screen suggests enabling a feature's required feature together with it and never does so itself. A `custom` value needs a separate confirmation. The home screen starts with the section Good to start with, which lists the starter bundles. Space on a bundle depends on its state, and first takes back its own waiting changes when it has any. On a bundle that is off or partly on, it opens the plan to turn it on: a route is asked first when there is more than one, and each consent the plan needs is asked. On a bundle that is on or set up, it asks whether to turn on the rest or turn the bundle off. On a bundle set by hand, it opens its details. The plan's changes wait until you press `s`, which opens the confirmation screen: read it to the end, then `y` saves them and `n` goes back. Below 60 columns the descriptions are hidden; below 40x10 the screen asks you to enlarge the window. `NO_COLOR` is respected, and `TERM=dumb` gives plain text.

**How a change is saved.** Changes wait until you save. A save is one batch, applied in this order:

1. `settings.json`: the switches go into the `env` block in one write.
2. The user's OMC config files: one key at a time, each under its own lock and compared with the value that was read before the change.
3. The commands of the switches that run one, one after another. A command does not run when a settings file could not be written or when a feature it needs did not change.

Each change gets its own result: changed, already set, refused, skipped or failed. A failed write stops the batch before its commands run. Nothing is switched on by the panel itself: listing, showing and doctor change nothing, and a switch is written only by `enable`, `disable`, `set`, `unset` or `reset`, or by a save on the screen after you confirm it. The panel sets no default of its own.

**How omc reads these switches.** `omc` commands read the switches saved in the `env` block of the user's `settings.json` when they start. A variable set in the shell wins over that file, even when it is empty. Only the user's file is read for this: a project file cannot switch a command on. Only values the registry knows are loaded, and a few variables that the registry marks as read by omc (a limit, a timeout, a path, a container image) take any text that is not blank. Claude Code passes the same `env` to sessions and hooks when they start, so a change reaches them in the next session.

**Keys.** The panel never prints or stores a key. A value from `settings.json` or a config file is shown only as `set` or `not set`. The panel writes no value item; keys are set in the shell or in your own files.

**`settings.json.bak`.** The first write that OMC makes to `settings.json` (from the panel or from `omc whats-new record`) keeps a copy of the file as `settings.json.bak`. Later writes leave that copy as it is, so it is the file from before the first write, not from before the last save. A `settings.json` that cannot be read is left as it was.

## Task List

Opt-in task lists of agents: an MCP tool the agent sends its list to, and the `PostToolUse` verifier that saves the list of every agent. Off unless `OMC_TASK_LIST=1`; without it the tool does not exist and the hook writes nothing.

### API

- Tool: `taskListTool` (`task_list`, `src/tools/task-list-tools.ts`). Arguments: `items` (the whole list: `content`, `status` of `pending`, `in_progress` or `completed`, optional `note`), or `advance`, `done` (1-based numbers or the text of a task) or `start` (a 1-based number or the text of a task), as in `update_plan`. The tool checks the shape of the call and confirms it; it stores nothing itself.
- Registered, when `OMC_TASK_LIST=1` is set as the module or the server loads, in the standalone MCP server, in the in-process server (`omcToolsServer`, `createOmcSession()`) and in the `allCustomTools` aggregate that `omc capabilities` reports. `OMC_DISABLE_TOOLS=task-list` hides it again in the two MCP servers.
- Storage and hook: `scripts/lib/jev-task-list.mjs` (`recordListCall`, `readList`, `syncList`, `sweep`, `nextList`, `updateShape`, `listPath`), the list is saved by `scripts/post-tool-verifier.mjs` (registered in `hooks/hooks.json`) while `OMC_TASK_LIST=1`. `scripts/jev-task-list-state.mjs` is a second entry point that is not registered (see HOOKS.md), and `scripts/jev-task-list-batch.mjs` logs one row per batch and is not registered either.

### Storage model

- One file per agent and session: `<log dir>/lists/<session id>/<agent id or main>.json`. `<log dir>` is `OMC_TASK_LIST_LOG_DIR` or `<state root>/state/task-list`, the state root of the project of the call (`OMC_STATE_DIR`, worktrees and a workspace marker apply).
- Every list call is first written as one event file in `<key>.events/` (no lock), then folded into the list file under a lock; the list is what the events give when they are replayed in the order of their calls, so a hook that was held up cannot put an older list over a newer one. Task ownership of the built-in `Task*` tools is kept in `_task/<id>.json`.
- A list keeps its newest 50 tasks; every text is masked and cut (the tool refuses a content or note over 2000 characters). Session directories idle for 7 days are removed by an hourly sweep that moves a directory aside before it judges it and merges it back when it is in use.
- Every function fails open: it returns `null` or `false` and never breaks the hook.

### Rules

- The list is what the agent itself sent to a list tool; nothing here judges the work.
- The HUD reads the main thread's list (read only, `src/lib/task-list-read.ts`) when the transcript has no todos. It is off unless `OMC_TASK_LIST=1` is set in the process environment or the env block of `settings.json`.
- Details, the event journal, retention and the log files: [HOOKS.md](./HOOKS.md#task-list-scriptslibjev-task-listmjs). Tool and enablement: [REFERENCE.md](./REFERENCE.md).

---

## Dreaming Lane

Opt-in advisory exploration (`OMC_DREAM=1`). `omc dream dry-run --limit 20 [--json]` reads the last commits (`git log`) and the `.omc` state and prints proposals:

- `dreaming_refactor_warning`: a file changed in 3 or more of those commits.
- `dreaming_memory_consolidation`: the same `evidence` text on 2 or more `goal_blocked`, `goal_user_blocked` or `goal_review_blocked` rows, counted over `.omc/ultragoal/ledger.jsonl` and every `.omc/ultragoal/plans/<id>/ledger.jsonl`.
- `dreaming_archive_suggestion`: a plan in `.omc/plans/` not changed for 30 days or more.
- `dreaming_exploration_proposal`: an open wish (a dream wish is not proposed again).

The preview carries `advisory: true`, `execution_allowed: false` and `delivery_spend_allowed: false`. The dry run writes nothing.

### Decisions

- `omc dream submit <id>` keeps a proposal as an idea wish under `dream:<id>` (needs `OMC_WISHLIST=1`). `promote`, `reject` and `defer <id>` change only that wish. `promote` prints the text for you; nothing runs.
- `omc dream loop-template` prints the body of `.claude/loop.md`: the dry run, run only when the task list is empty.
- The `dream` skill (`skills/dream/SKILL.md`) is manual (`disable-model-invocation: true`), so it adds no context until it is invoked.

---

## Team Task Escalation Marker

A worker that cannot go on with a team task can say so in the first line of its terminal text: `ESCALATE: <lane>`. The task then records the lane, so the leader and other internal consumers can route the task without parsing free text.

### Types

- `TeamTaskEscalation` (`src/team/types.ts`, exported from the `oh-my-claudecode/team` entry point like `TeamTaskV2`): `lane` (the text after the marker, trimmed), `source` (always `terminal_result`) and `recorded_at` (ISO time of the transition).
- `TeamTaskV2.escalation?: TeamTaskEscalation`: set on the task file by the terminal transition (`src/team/state/tasks.ts`, `extractEscalationLane`).

### Marker contract

- The marker counts only on the first non-empty line of the text, after optional leading white space: `ESCALATE:`, optional white space, then a lane. Blank lines before the marker are skipped; the lane is the rest of that line, trimmed, and may itself hold colons.
- A marker on a later line, a marker without a lane or with a blank lane, and text that is not a string record nothing.

### Terminal transitions

- A transition to `completed` reads the marker from `result`; a transition to `failed` reads it from `error`. Each terminal transition replaces the field: a transition whose text has no valid marker clears an `escalation` an earlier transition recorded. Transitions to other statuses leave it unchanged.
- The marker changes nothing else: the task still ends `completed` or `failed` and the claim is released as before.
---

## Team Task Claim Lease Length

The claim lease of a team task (granted by claim, by renewal and by recovery adoption, `src/team/state/tasks.ts`, `taskLeaseMs`) defaults to 15 minutes. `OMC_TEAM_TASK_LEASE_MS` sets another length in milliseconds. It is off unless set: without it the lease stays 15 minutes.

- A value that is not a positive number (empty, non-numeric, zero, negative, `Infinity`) falls back to 15 minutes.
- A larger value is capped at 4 hours (14400000 ms).
- Read at each claim, renewal and adoption; a lease already written keeps its end time.
- A lease longer than the renewal interval the worker instructions give (10 minutes) still works: renewal extends it. A lease shorter than that interval is not protected by the instructions, so dead-worker recovery can requeue a live worker before its first renewal.
---

## Provider Session Slots and the Pool Hold

Machine-wide limit on concurrently running provider sessions, and the hold that keeps the pool blocked while a limit
pause lasts (`scripts/provider/lib/slots.cjs`; state files under `<stateDir>/slots/`). Consumed by
`scripts/provider/provider-slot-hold.cjs` (the pool holder), `provider-launch.cjs` and `provider-worker.cjs` (session
starts), `provider-task.cjs` (read-only start check); operator documentation in
[PROVIDER-WORKERS.md](./PROVIDER-WORKERS.md).

### API

- `sessionLimit(profile)`: the validated `profile.limits.maxSessions` (an integer from 1 to 1024), a `ProfileError` for anything else.
- `acquireSlot(profile, env)`: takes a session slot for this process, waiting up to `profile.limits.slotWaitMs` for one to free.
- `tryAcquireSlot(dir, limit, ownSlots?)`: one atomic take under the slot lock; null when the lock is busy, a live pause marker of another holder stands, or no slot is free.
- `releaseSlot(file)`: removes the slot file when it belongs to this pid.
- `holdSlots(dir, limit)`: takes and holds every free session slot for this process while it runs, the pool holder of a limit pause. The pause is claimed at the start and unmarked at the release; `take()` retries a claim the directory refused and throws while the marker does not stand, so the holder never holds slots without the pause being visible to regular takers; `release()` removes the marker and frees exactly the slots this holder took.
- `claimPause(dir)`: publishes the pause marker of this holder (`.pause-<pid>` with `{ pid, ts, start }`, where `start` is the start identity of the holder's process, see the rules) under the slot lock, so a claim is serialized with every slot write and never lands inside an open critical section of a taker. Returns whether the write landed; when the lock does not come within a few passes, or a directory or an unwritable file sits at the predictable path, the claim is left to the retry of the holder's next pass (holdSlots re-claims on every take).
- `pauseInForce(dir)`: read-only scan of the live pause markers (this pid, or a live holder whose start identity no read names another life of; the slot age limit judges only markers that name no identity); removes nothing.
- `startIdentities(pids)`, `namesAnotherLife(record, current)`: the start identities of a set of pids read with one probe of the platform (null where an identity cannot be read), and the rule that judges a record by them (another life only when a read identity differs from the one the record names); the read-only start check of `provider-task` judges the slot files with the same two.

### Rules

- A live marker of another holder keeps every regular taker from a slot, also when a slot is free; the holder itself is exempt while its own marker stands, so the pool stays held between the holder's refill passes.
- Markers of dead holders, of holders past the age limit that name no identity, and of holders whose start names another life of their pid are cleaned up by the next taker: every marker is validated on its own freshly read content at cleanup time, so the pool unlocks itself after a holder that died without its release, and the live set a taker reads back is scanned after that cleanup, so a marker published while the taker read the directory refuses it instead of being missed.
- A marker or a slot file may name the start identity of its process (field 22 of `/proc/<pid>/stat` on Linux, the start time `ps` reports on macOS, the .NET start time ticks on Windows; null where no identity is readable): it stands until an identity read at the named pid names another start, so a recycled pid neither keeps a dead pause in force nor inherits the exemption of its previous life, and a slot of a recycled pid frees the capacity again. An identity the reader cannot read back (a probe that fails or times out, a procfs that hides the pid) proves nothing: the record is then judged by the pid alone, so a failed probe never deletes the marker of a live holder or frees the slot of a live session. A scan reads the identities of all records it judges with one probe of the platform (`startIdentities`), so the critical section under the slot lock stays within a few probe timeouts however many slots stand. Records without the field, from an older writer or a host where no identity is readable, are judged by the pid alone, and only they by the slot age limit: a record that names the start of its owner stands as long as the owner lives in that life, however old it is, so a pause held for weeks (the weekly pause the guard extends at successive resets) does not age out under a holder that keeps running.
- The holder command (`provider-slot-hold`) is in the default blocked commands of the worker Bash guard (`guard.blockedCommands`), so a worker cannot run the holder and keep the pool blocked with a live stdin.

---

## Sandbox Snapshots and Forks

Provider-neutral snapshots and branches for a sandbox, and the `local_worktree` provider that is the only one so far
(`src/features/sandbox/`). The module entry point is `src/features/sandbox/index.ts`; `spi.ts` holds the record shapes
and fidelity tiers, `local-worktree.ts` the provider, and `registry.ts` the registry file. Record shapes and tiers
follow the loopx RFC provider-neutral-sandbox-snapshot-fork-spi-v0 (Apache-2.0).

A snapshot is a checkpoint (`createCheckpoint` in `src/features/checkpoint/`): a git shadow commit published under
`refs/omc/sandboxes/<registry key>/` that holds the tracked, modified and untracked-but-not-ignored files. A fork is a
detached git worktree under `.omc/sandboxes/<branchIsolationId>`. Fidelity is `filesystem_only`: no process state is
captured.

### API

- `createLocalWorktreeProvider(cwd)`: the provider of the repository that contains `cwd`; throws `git_failed` outside one.
- `LOCAL_WORKTREE_HANDLE`: the repository's own worktree, the only parent a `local_worktree` snapshot is taken from.
- `registryKeyFor(root)`, `registryPathFor(root)`: the key of a repository's registry and the path of the file, `.omc/state/sandbox/registry-<key>.json` (`key` is a digest of the toplevel, so sub-repositories that share a workspace `.omc/` never see each other's snapshots).
- `snapshot(handle, request)`: takes a snapshot at `request.target_tier` and returns its `SandboxSnapshotDescriptor` (`snapshot_id`, `parent_sandbox_id`, `fidelity_tier`, `rootfs_digest` — the git tree id — and `byte_size`, the summed blob sizes).
- `fork(snapshotId)`: adds a detached worktree of the snapshot and returns its `SandboxBranchHandle` (`branch_isolation_id`, `snapshot_id`, `location`, `egress_policy_id` — null, the provider enforces none — and `achieved_fidelity`).
- `destroy(branchIsolationId)`: removes the branch's worktree and its registry entry; `false` when there was no such branch.
- `release(snapshotId)`: drops the parent's holder; `false` when the snapshot is unknown or the parent does not hold it.
- `list()`: the provider's `SandboxListing` — `{ snapshots, branches }` as the registry records them.
- `FIDELITY_TIERS`, `isTierAchievable(requested, peak)`, `assertSnapshotRequest(handle, target, peak)`: the tier order `filesystem_only < filesystem_and_env < process_tree_quiesced < microvm_memory_exact` and the check that refuses a tier above the provider peak.
- `SandboxError` with code `snapshot_not_found`, `snapshot_ambiguous`, `fidelity_unavailable`, `git_failed`, `registry_invalid`, `unsafe_branch_location`, `submodule_dirty` or `embedded_repository`.

### Rules

- Snapshots are held by holder tokens: `parent` once the parent takes the snapshot, `branch:<branchIsolationId>` for as long as a branch lives. A snapshot goes when its last holder is dropped, and only then is the retention ref in this worktree's namespace deleted, so one branch leaving never removes a snapshot another holder still forks from. Re-snapshotting an unchanged tree yields the same shadow commit and keeps the holders it already has.
- Each worktree keeps its snapshots under its own ref namespace (`refs/omc/sandboxes/<registry key>/`) and never deletes the `refs/omc/checkpoints/` ref, so calling `createCheckpoint` for a sandbox does not add an entry to `omc checkpoint list`. Linked worktrees share one object database: an unchanged tree snapshotted at the same timestamp is the same shadow commit in both, and a shared ref name would let one worktree's `release` delete the commit the other still holds. The per-registry lock cannot reach across registries, so the namespace, not the lock, is what isolates them.
- A fork whose `git worktree add` fails still cleans up: a failing `post-checkout` hook leaves the worktree registered and populated while the command exits nonzero, so the branch's checkout is removed before the error is reported and no branch record is written.

The `snapshot`, `fork`, `destroy`, `release` and `list` contract and its rules are in this section; `createCheckpoint` takes an optional `refPrefix` for a caller that names its own retention namespace.
- The checkpoint and the registry entry that holds it are made under the registry lock (`.lock` next to the registry file, `src/lib/file-lock.ts`), as is every other read-modify-write, so a concurrent `release` or `destroy` cannot delete a ref that a `snapshot` is about to register. Commands wait up to 30 seconds for the lock.
- A snapshot id is a prefix of at least four hex characters of the short id or of the native ref. A prefix that matches more than one snapshot is `snapshot_ambiguous` rather than a guess; no match is `snapshot_not_found`.
- The registry is validated when it is read, with a Zod schema for both record kinds: the file, both maps, every field of every snapshot descriptor and branch record, a known fidelity tier, the `local_worktree` provider id, a snapshot `native_ref` that is its key, and queued removals (commit ids for snapshot refs, and module-store relative paths plus commit ids for module pins). A record that is not fully shaped, or that names another provider, is `registry_invalid` — a clear failure instead of a crash or a record that silently drops out of `list()`. Writes go through a temporary file and a rename, so a registry file is never half written.
- `destroy` reads the location from the registry, so it refuses (`unsafe_branch_location`) a path outside `.omc/sandboxes/`, a location that is not exactly that branch's own entry, a symlinked location, a location that resolves outside that directory after every symlink on the way is followed, and an existing checkout that belongs to another repository (a shared `.omc/`, from a workspace marker or `OMC_STATE_DIR`, holds several) — `git worktree remove --force` follows a symlink and would delete its target. Only the recorded worktree's registration is removed, also when its directory was deleted by hand: `git worktree prune` is never run, because it would also drop an unrelated checkout whose directory is temporarily unavailable. A registration is matched by resolved path, so a symlinked sandboxes directory still matches the path git registered.
- A snapshot whose registry write fails removes the retention ref it just published, because no record holds it; a snapshot whose record already existed keeps the ref and its holders. A ref deletion that git refuses (a stale `<ref>.lock`, say) is queued in the registry (`pending_ref_removals`, native commit ids only, so an edited file cannot name another ref) and retried by the next `release` or `destroy`, so a snapshot's record and its ref never diverge permanently. Module-pin deletions that git refuses are queued the same way (`pending_module_pin_removals`) and retried; each module store is resolved and canonicalized against this repository's own `modules/` directory before any ref is written or deleted, so an edited registry cannot point a release at another repository's store. A snapshot taken again with the same tree cancels a queued deletion of its ref, and a queued entry whose commit a live record holds again is never deleted.
- A fork materializes initialized submodules (`git submodule update --init --checkout --reference <parent module> -- <path>`, so a `submodule.<name>.update` strategy such as `none` cannot leave one empty and a module at a locally committed, unpushed revision comes from the parent's object store; the borrowed objects are then repacked into the module's own store and the alternates file is dropped, so a parent reset or prune cannot break the branch; the loop follows the captured gitlinks, so a module deleted from the checkout is not materialized, and it recurses into nested modules with their own parent store, which may be the store `git submodule deinit` leaves behind, even when the outer module had no parent copy to borrow from) before it reports success, so the branch holds the whole filesystem it claims; a submodule that cannot be fetched fails the fork and removes the checkout. A snapshot pins every captured module commit in that module's own object store (`refs/omc/sandbox/<registry key>/<commit>`, namespaced so providers of a superproject and a submodule sharing a module store never delete each other's pin) before it registers, because the superproject's shadow commit keeps only the gitlink and a parent reset or prune must not drop a module commit the snapshot still holds; the pins are kept in the snapshot record (module store relative to the repository's git directory, and commit), so the last holder drops them even for a module deinitialized meanwhile; a snapshot whose registration fails drops the pins it took. A snapshot refuses (`submodule_dirty`) while a gitlink in the captured tree has uncommitted changes, checked in every captured module recursively against a temporary index seeded from the captured tree (no assume-unchanged flags, so an edited file marked `--assume-unchanged` cannot pass as clean; skip-worktree flags are preserved for sparse checkouts) and with `--ignore-submodules=none` so a module's own `submodule.<name>.ignore` policy cannot hide a change in a nested module that the snapshot would miss, because it captures only the committed gitlink and a fork would restore content the snapshot never held — the tree is what decides, so a module added but not staged is checked too; nested declarations and gitlinks are read through each module's git directory, so a deinitialized module's retained store still snapshots; a submodule that is not initialized has no working tree to capture and is skipped. A checkpoint stages with `--sparse` in a sparse checkout, applies its exclusions while staging (so an excluded path is never visited; a symlinked state directory is excluded at the symlink, because git refuses a pathspec below one), keeps the entries the checkout leaves out of the working tree by restoring them from the real index (a materialized file, or a directory replaced by a file, is left as the worktree has it), and drops any remaining excluded entry from its temporary index by name, so a snapshot holds every tracked file with `.omc/` outside the sparse cone. A fork checks that tree out without the parent's sparse patterns (`-c core.sparseCheckout=false`), so a file the parent had materialized outside its cone is in the branch as well.
- A nested git repository that is no declared submodule is `embedded_repository`: git stores it as a gitlink only, and a fork has no submodule declaration to materialize it, so the branch would hold an empty directory. The declarations are read from the snapshot tree (`git config --blob <tree>:.gitmodules`), so a sparse checkout that leaves `.gitmodules` out of the working tree still recognizes its modules.
- Every git command runs with a 60-second timeout (`OMC_SANDBOX_GIT_TIMEOUT_MS` overrides it) and is killed on expiry, so a checkout hook or filter that never returns cannot block the MCP process or the registry lock; a timed-out fork fails as `git_failed` and its checkout is removed.
- The sandbox directory and the registry directory are left out of every snapshot, so a fork never restores another sandbox's files into its branch.
---
---

## PR Fleet

Registry of the PRs that the PR fix loop keeps moving, and escalation to a human when the fix loop stops on one (`src/features/pr-fleet/index.ts`). All GitHub access goes through the injected `gh` runner (`FleetContext.gh`), so the policy is testable without a network.

### Configuration

| Variable | Default | Behavior |
|----------|---------|----------|
| `OMC_FLEET` | off | The feature is on only when set to exactly `1` (`fleetEnabled(env)`). Recording and rearm refuse to run while `FleetContext.enabled` is false, before any `gh` call. |
| `OMC_FLEET_MAX_ROUNDS` | `8` | Positive integer ceiling on recorded rounds before escalation (`readFleetSettings(env)`). Unset or empty takes the default; a malformed value throws `FleetError` instead of being guessed. |
| `OMC_FLEET_AUTO_RELEASE_DAYS` | `3` | Positive number of days (fractions allowed) a stopped PR waits before `sweepFleetPrs` releases its `omc:takeover`; `omc:needs-human` stays. Unset or empty takes the default; a malformed value throws `FleetError` instead of being guessed. |

### State

The registry lives at `pr-fleet.json` in the OMC state directory passed as `FleetContext.stateDir` (normally `.omc/state/pr-fleet.json`) as `{ version: 1, prs: Record<string, FleetEntry> }`, keyed by `HOST/OWNER/REPO#pr` (`prKey`, with `github.com` as the default or `GH_HOST`-resolved host). The loader validates the registry and every entry with Zod and requires each registry key to equal `HOST/OWNER/REPO#pr` of its entry; a corrupt, non-object, array-shaped, incomplete or identity-mismatched registry throws `FleetError` rather than resetting or rewriting the round counts. Reads, changes and writes are serialized under a file lock and written atomically, so a concurrent `omc fleet` process does not lose entries.

### API

```typescript
import {
  FLEET_NEEDS_HUMAN_LABEL, // 'omc:needs-human'
  FLEET_TAKEOVER_LABEL,    // 'omc:takeover'
  NEEDS_HUMAN_MARKER,      // '<!-- omc-fleet needs-human -->'
  FleetError,
  fleetEnabled,
  prKey,
  readFleetSettings,
  readFleetState,
  recordFleetRound,
  rearmFleetPr,
} from './features/pr-fleet/index.js';

const ctx: FleetContext = { stateDir, gh, settings: readFleetSettings(env), enabled: fleetEnabled(env), now: Date.now() };
const entry = recordFleetRound(ctx, { repo: 'owner/repo', pr: 12, round: 1, verdict: 'progress' });
const rearmed = rearmFleetPr(ctx, 'owner/repo', 12);
```

- `FleetVerdict` is one of `progress`, `waiting`, `ready`, `blocked`, `failed`; `blocked` and `failed` count toward the failure streak.
- `FleetEntry` records `rounds`, `lastRound`, `lastVerdict`, `consecutiveFailures`, `takeover`, `generation` (a new id for each arm), `armedAt`, `needsHumanAt` (set before the escalation's `gh` calls), `escalationApplied` (true once the label and comment are done), `labelApplied` (the label reached GitHub, so its later removal is a rearm), `labelBaselineAt` (GitHub's time of the last needs-human label event before the stop's first add, or `null` when there was none; absent on entries written before it existed), `notifiedAt` (the comment that notified the stop; GitHub's time for an imported stop), `rearmPending` and `rearmIntentAt` (a rearm's intent, written before its label edits), `restoreTakeover` (a release's restore intent) and `releasedAt`.
- `recordFleetRound(ctx, input)` validates the `RoundInput` with Zod before any `gh` call or state write (invalid values such as negative/non-integer rounds throw `FleetError`), finishes any persisted rearm intent first, takes the PR over on the first record (creates `omc:takeover` and `omc:needs-human` labels as needed, then adds `omc:takeover`), persists the round, and escalates once thresholds are met.
- `rearmFleetPr(ctx, repo, pr)` clears an escalation after a person has looked at the PR: persists `rearmPending` and `rearmIntentAt` before editing labels, restores `omc:takeover` first and then removes `omc:needs-human` (a 404 is tolerated), resets `rounds` and `consecutiveFailures` to 0, clears `needsHumanAt`, `escalationApplied`, `labelApplied`, `notifiedAt`, `restoreTakeover` and `rearmPending`, and sets a new `generation` and `armedAt`. If a label edit fails or the process exits mid-rearm, a later `rearmFleetPr` or `recordFleetRound` finishes the pending rearm.

### Escalation rules

- Thresholds: after `OMC_FLEET_MAX_ROUNDS` records (default 8), or 3 consecutive `blocked`/`failed` rounds in a row; a non-failure verdict resets the streak.
- Escalation adds `omc:needs-human` and posts one comment carrying `<!-- omc-fleet needs-human -->` and `<!-- omc-fleet escalation:<generation> -->`. A comment carrying the current generation's escalation marker counts for the stop whatever its date. A retry also accepts a needs-human comment with no current-generation marker only when GitHub dates it at or after that stop's label, within a small clock tolerance, so an earlier stop's comment never notifies a later one.
- The round and the stop (`needsHumanAt`, with `escalationApplied` false) are persisted under the registry lock before the `gh` calls and stay set independently of later verdicts, so a failed or interrupted escalation retries on the next record even if the failure streak resets. `escalationApplied` is set only once the label and comment effects complete.
- Before a stop's first label add, its `labelBaselineAt` is stored: GitHub's time of the last needs-human label event before that add. A retry keeps the stored value. A stop is dated only by a label event later than its baseline, so a label that an earlier stop left on the timeline never makes a new stop look rearmed. An entry without `labelBaselineAt` (written before the field existed) is never dated from the timeline: its stop is kept and its escalation is retried.
- A per-PR effects lock serializes escalation and rearm GitHub calls across processes; concurrent records leave pending work to the lock holder, and a lock holding a complete payload from a dead owner is reaped immediately only once its tracked `gh` child process (published by `defaultGhRunner` to the lock's `.child` file with its PID and process-start identity) is also gone, is not a zombie, and does not have a confirmed mismatched start identity (an unavailable identity falls back to PID liveness), so a surviving child finishes before another process resumes and a reused PID cannot hold the lock. Incomplete payloads and in-flight child markers keep a 30 s grace period so a paused publisher is not preempted. `rearmFleetPr` waits for the same lock so an in-flight escalation cannot re-apply `omc:needs-human` after a rearm.
- After a rearm, the new `generation` makes an earlier stop's marker comments stop counting, so the next escalation posts a fresh comment.
- `listFleetPrs(ctx, repo)` lists the open PRs under `omc:takeover` with their `FleetPrState` (working, conflicting, ci-red, idle or needs-human). `sweepFleetPrs(ctx, repo)` releases at most `AUTO_RELEASE_LIMIT` (3) takeovers per run, of PRs whose stop is older than `OMC_FLEET_AUTO_RELEASE_DAYS`: it removes `omc:takeover`, keeps `omc:needs-human` and posts the `<!-- omc-fleet auto-release -->` comment. A pending rearm of a PR is finished before that PR's release is considered.

---

## Effect Journal

One record per protected effect key under `<stateDir>/effects/<scope>/<sha256(key)>.json`, written under a cross-process
file lock before the provider is called. A record stores the scope, the key, its binding hash, the state and the
provider's receipt only; argument payloads are never written, and a terminal record is never changed again.

### API

```ts
import { beginEffect, transitionEffect, readEffectRecord, findEffectRecordsByKey, effectRecordPath } from './features/effect-journal/index.js';

beginEffect({ stateDir, scope, key, bindingSha256 }): BeginResult;
transitionEffect({ stateDir, scope, key, bindingSha256?, to, receipt? }): TransitionResult;
readEffectRecord(stateDir, scope, key): EffectRecord | undefined;
findEffectRecordsByKey(stateDir, key): EffectRecord[];
effectRecordPath(stateDir, scope, key): string;
```

- `BeginResult.status` is `created`, `existing` or `binding_conflict`; `TransitionResult.status` is `updated`,
  `unchanged` or `binding_conflict`.
- `beginEffect` writes the `intent` record or returns the record that already holds the key. The same key with another
  binding is reported as `binding_conflict` and nothing is written.
- The owner command (which has no binding) omits `bindingSha256` on `transitionEffect`. A record with another binding is
  left alone and reported as `binding_conflict`.

### States and transitions

`intent → dispatched → accepted | rejected | no_change | outcome_unknown`, and `outcome_unknown → accepted | rejected |
no_change`. `intent` is written only by `beginEffect`. A terminal transition needs a receipt whose `decision` is that
state, and a non-terminal state takes no receipt; `accepted`, `rejected` and `no_change` never change again, so a replay
returns the stored decision and receipt.

While one caller holds the accept fence of a record (`<record>.accept.lock`, beside the record file), another caller of the same key does not query the provider and does not move the record: it returns the stored outcome. While the accept runs on a dispatched record it returns `outcome_unknown`; while the record is still in intent it returns `outcome_unknown` with a message to retry. The fence is never taken from a live holder. A fence whose holder is gone (its PID is dead, or another process has taken the PID, judged by the start identity the fence records) is reclaimed after two provider rounds (the timeout plus the kill grace each). A taken PID cannot be told on Windows, where no start identity is recorded, nor on Linux across PID namespaces or with an unreadable namespace: there the live PID keeps the fence. That age is a heuristic, not a guarantee: only the parent ends the provider tree, so a detached provider child can still run after the fence is reclaimed.

A scope is canonical lower case, matches `[a-z0-9][a-z0-9_-]*` (no dots, which Windows would strip) and is not a Win32
device name (`con`, `nul`, `com1` and so on), so two scopes cannot share a directory on a case-insensitive filesystem.
A key is a string without unpaired UTF-16 surrogates: a lone surrogate would encode as U+FFFD and alias another key's
record, so it is refused.

### Usage example

```ts
const begun = beginEffect({ stateDir, scope: 'release', key: 'tag-v1', bindingSha256 });
if (begun.status === 'binding_conflict') throw new Error('the key is bound to another effect');

// A retry may find the record left at any earlier step of this same effect.
const state = begun.record.state;
if (state === 'intent') {
  transitionEffect({ stateDir, scope: 'release', key: 'tag-v1', bindingSha256, to: 'dispatched' });
}
if (state === 'intent' || state === 'dispatched' || state === 'outcome_unknown') {
  transitionEffect({
    stateDir,
    scope: 'release',
    key: 'tag-v1',
    bindingSha256,
    to: 'accepted',
    receipt: { decision: 'accepted', receipt_id, projection, source: 'provider' },
  });
}
// accepted, rejected and no_change are terminal: read the stored receipt instead of moving the record again.
```

