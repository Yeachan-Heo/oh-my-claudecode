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
  maxIterations?: number;              // default: 10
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

- Windows: a window is handed over after `OMC_OBSERVER_QUIET_MS` of quiet (default 10 minutes), at `OMC_OBSERVER_MAX_MSGS` lines (default 50) or `OMC_OBSERVER_MAX_AGE_MS` after its first line (default 1 hour). A silence of 4 hours starts a new conversation. At most 20 windows wait for the model; an older one is skipped with a log line.
- Names: `<omcRoot>/observer/contacts.json` maps addresses to names. A phone number without a name is written as `Phone ending 0001`.
- Chats: one-to-one chats are skipped unless `--include-direct`; `--chat <id>` (repeatable) keeps only the named chats. A chat without a known name is not written.
- Model: one `claude -p` child per window (`scripts/provider/lib/claude-child.cjs`). Secrets are masked before the model sees the text.
- Replay: `omc observe --replay <file.jsonl> --dry-run` prints the windows with no model call and no wiki write.
- iMessage (Photon): `omc observe setup imessage` checks the SDK `@photon-ai/advanced-imessage` (installed under `~/.omc/observer/imessage/`) and the credentials, then saves `~/.omc/observer/imessage/config.json` (mode 0600). Secrets come from `PHOTON_PROJECT_SECRET` or `PHOTON_IMESSAGE_TOKEN`, never from the command line; `PHOTON_PROJECT_ID` and `PHOTON_IMESSAGE_ADDRESS` may also be passed as `--project-id` and `--address`. `omc observe --source imessage` listens to the saved line.
- Slack: `omc observe slack add --name <source> --channel <id>... --dry-run` checks the bot token (`OMC_OBSERVER_SLACK_TOKEN`, `xoxb-`, read scopes only) and the channels, then prints the notice to post in each channel. Saving needs `--members-notified`; the file keeps the SHA-256 of the notice, not its text. `--backfill-days` (0 to 365, default 30) sets how far back threads are read. Private channels, direct messages and external channels are refused. `omc observe --source slack --slack-source <name>` reads the threads; the token is checked again before it starts.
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

## Verification Ledger

Durable, append-only record of verification verdicts at
`.omc/state/verification-ledger.tsv`, shared by `babysit`,
`create-verification-skill`, `create-formal-verification-skill`, and
`correct`.

### API

```ts
import { appendLedgerEntry, readLedger } from './features/verification-ledger/index.js';

await appendLedgerEntry(path, {
  ts: '2026-10-26T00:00:00Z', kind: 'babysit', verdict: 'unit-test-verified', evidence: 'npm test',
});
const entries = await readLedger(path);
```

### Verdicts

`live-ui-verified` | `unit-test-verified` | `type-check-only` |
`enforcement-verified` | `formally-verified` | `verifier-blocked` |
`verifier-failed`

### Rules

- The verdict records what was actually exercised — never stronger than the evidence
- Cells starting with a formula character are `'`-prefixed; tabs/newlines flatten; append-only, history is never rewritten
- Vocabulary credit: pstack orch ledger (see docs/CREDITS.md)

## Local Voice Conversation

Read assistant replies aloud, speak requests into a tmux pane, and start a turn with a wake word. Everything is off by default. `OMC_VOICE=1` turns on the voice feature.

### Commands

- `omc voice status`: switch, engine, chosen voice.
- `omc voice list [limit]`: up to 50 voices, 12 by default.
- `omc voice listen [--pane <id>]`: records one utterance and types its text into the pane (`TMUX_PANE` by default) with Enter. The pane must run Claude Code: the text is typed into it, and a shell pane would run it as a command. The stop phrase (`voice.stopPhrase`, default `stop`) only interrupts speech.
- `omc voice wake get|set <words...>`: trigger words, default `hey omc`; at most 32, 64 characters each.
- `omc voice wake run [--pane <id>]`: runs `OMC_VOICE_WAKE_CMD`; a detector line that contains a trigger (lower case, after normalization) runs one `listen` turn. Other lines start nothing, and a line that arrives during a turn is dropped. A failed turn is printed at once and the detector keeps running. SIGINT, SIGTERM or SIGHUP to omc ends the detector. A detector ended by a signal is reported by that signal's name.
- Hands-free needs SoX (`rec`) or `OMC_VOICE_REC_CMD`. Without them the ffmpeg fallback waits for ENTER on the terminal, so a wake turn does not start by itself.
- `omc voice set <id|name|part of a name>`: saves `voice.voiceId` to `.omc-config.json`. An existing file is written in place, so a symbolic link to it stays a link. The saved voice is shown by `omc voice status`; the speech engine does not receive it until the speech hook lands.

### Variables

| Variable | Default | Behavior |
|----------|---------|----------|
| `OMC_VOICE` | off | `1` turns the voice feature on. It reads the reply of a Stop aloud, except the Stops that the guards before the speech step end (context limit, critical context, user abort, auth error, scheduled wakeup, pending background work); those replies are not spoken. Read in `scripts/lib/voice-speak.mjs`. Only the plugin hook speaks: the standalone `persistent-mode.mjs` copy that the installer puts in `templates/hooks` has no voice code and stays silent. `omc voice status` also prints the switch. It also adds a spoken-request note to prompts within 60 seconds of a spoken request, read by `scripts/keyword-detector.mjs`. The marker and the speech record are shared by all sessions of the state directory: the first prompt, in any session, that reaches the hook within 60 seconds takes the note and stops the speech, so with several Claude sessions open the note can land in another session than the one that heard the request. |
| `OMC_VOICE_LANG` | `en` | Language for the speech text (`en` or `pl`). |
| `OMC_VOICE_REWRITE` | deterministic | `model` rewrites the reply with `claude -p --model haiku`; any failure or 8 seconds falls back to the deterministic text. |
| `OMC_VOICE_TTS_CMD` | platform engine | Argv template that speaks a reply, with `{text_path}` and `{voice}` (the `voice.voiceId` from `omc voice set`); run without a shell. Default: `say` on macOS, `espeak-ng` on Linux. A template with `{audio_path}` is refused with a message that names `OMC_VOICE_TTS_WAV_CMD`. |
| `OMC_VOICE_TTS_WAV_CMD` | off; unset, the platform file form (`say -o` on macOS, `espeak-ng -w` on Linux) | Argv template that writes a WAV file, for Telegram voice notes only, with `{text_path}`, `{audio_path}` (the file to write) and `{voice}`; run without a shell. It must contain `{audio_path}`. |
| `OMC_VOICE_LIST_CMD` | platform list | Prints one voice per line: `id<TAB>name`. |
| `OMC_VOICE_REC_CMD` | SoX `rec`, else ffmpeg | Argv template with `{audio_path}`; runs until it exits. |
| `OMC_VOICE_STT_CMD` | none | Argv template with `{audio_path}`; prints the text on stdout. |
| `OMC_VOICE_STT_URL` | none | OpenAI-compatible `/v1/audio/transcriptions` endpoint. |
| `OMC_VOICE_STT_KEY` | none | Bearer token for `OMC_VOICE_STT_URL`. Never printed. |
| `OMC_VOICE_WAKE_CMD` | none | Your detector process. It gets `OMC_VOICE_WAKE_TRIGGERS` (JSON) and prints one line per detection. The line must contain a trigger as a substring (after lower-casing and space normalization): a line with `hey_omc` or with no trigger does not start a turn, and a banner that repeats a trigger starts one. Print the matched trigger text. |
| `OMC_VOICE_TELEGRAM` | off | `1` transcribes Telegram voice messages that reply to a registered session message and injects the text as `[voice] <text>`. Needs reply listening (`OMC_REPLY_ENABLED`), `ffmpeg` and a speech recognizer (`OMC_VOICE_STT_CMD` or `OMC_VOICE_STT_URL`). Messages over 120 seconds or 20 MB are dropped; a recognizer that takes over 60 seconds is abandoned. |
| `OMC_VOICE_TELEGRAM_REPLY` | off | `1` sends a `session-idle` reply as a Telegram voice note (OGG/Opus, replying to the text message) when the last voice message was delivered to this session within the previous 10 minutes. The voice note goes to the chat and bot of the `session-idle` Telegram config, only when that config is enabled. Needs `ffmpeg` and a file engine (`OMC_VOICE_TTS_WAV_CMD` or the platform default); without `ffmpeg` nothing is sent by voice, and the reason is written to `reply-listener.log` in the state directory. The voice note reads the same reply text as the text message, so it also needs `OMC_NOTIFY_LAST_REPLY=1`. |

The speech engine runs without `OMC_*` variables and without credential variables (`*_API_KEY`, `*_TOKEN`, `*_SECRET`, `*_PASSWORD`).
Speech stops when a spoken request arrives, or on the stop phrase.


### Implementation

- Modules: `src/voice/` (`speech-text.ts`, `tts.ts`, `config.ts`, `voices.ts`, `stt.ts`, `record.ts`, `listen.ts`, `pending.ts`, `wake.ts`); CLI: `src/cli/commands/voice.ts`.
- Hooks: the Stop path of `scripts/persistent-mode.mjs` calls `scripts/lib/voice-speak.mjs`, and the prompt hook of `scripts/keyword-detector.mjs` calls `scripts/lib/voice-pending.mjs`. They add no hook entry and load the compiled `dist/voice` modules only while `OMC_VOICE=1`.
- Speech and wake need a built `dist/` (`npx tsc -p tsconfig.build.json`).
- The model variant runs `claude` with no tools, no settings, no MCP servers, in an empty directory, and kills its whole process group on timeout or on an over-long reply.

## Jev Task-Size Configuration

Optional environment variables to customize heavy-mode suppression in active task-size mode (`OMC_JEV=task-size:active`). By default, `keyword-detector.mjs` drops heavy modes (`ralph`, `autopilot`, `ralplan`) when Jev answers `small` with confidence ≥ 0.9 AND the classifier agrees or a size prefix is found. Slash commands at prompt start are never suppressed.

### Variables

| Variable | Default | Behavior |
|----------|---------|----------|
| `OMC_JEV_TASK_SIZE_NOTICE` | unset | Set to `1` or `true` to report suppressed modes and their reasons in `additionalContext`, matching the TypeScript bridge's output format. Also enables use of `taskSizeDetection` word limits from config (default 50/200). |
| `OMC_JEV_TASK_SIZE_PREFIX_WINS` | unset | Set to `1` or `true` to let a classifier size prefix (`quick:`, `simple:`, `tiny:`, `minor:`, `small:`, `just:`, `only:`) drop heavy modes regardless of Jev's confidence or answer. |
| `OMC_JEV_TASK_SIZE_SLASH_ANYWHERE` | unset | Set to `1` or `true` to keep heavy modes from slash commands anywhere in the prompt (`/ralph`, `/omc:ralph`), not just at the start. Filenames (`/ralph.md`) and paths (`a/ralph`) are excluded. |

### Implementation

- Script: `scripts/keyword-detector.mjs`
- Config keys read: `taskSizeDetection.enabled`, `taskSizeDetection.suppressHeavyModesForSmallTasks`, `taskSizeDetection.smallWordLimit`, `taskSizeDetection.largeWordLimit`
- See `HOOKS.md` [Task size: heavy-mode suppression](JEV.md#task-size-heavy-mode-suppression) for full behavior documentation

## Jev Model Routing: Named Models

Optional switch for the active `model-routing` point (`OMC_JEV=model-routing:active`). By default Jev is asked only about Task/Agent calls whose model is `haiku`, `sonnet` or `opus`.

### Variables

| Variable | Default | Behavior |
|----------|---------|----------|
| `OMC_JEV_MODEL_ROUTING_NAMED_MODELS` | unset | Set to `1` or `true` to ask about calls whose model (the call's own, an `agents.<name>.model` override, or the `model:` of a plugin, project or user agent definition) is none of `haiku`, `sonnet` or `opus`, such as `fable` or a model of another provider. Where the provider is not Claude, or `forceInherit` is on, the named model stays unless the provider maps the tier Jev picks natively; only the effort is set then. |

### Implementation

- Script: `scripts/pre-tool-enforcer.mjs` (`recordModelRoutingShadow`)
- See [Model routing: what Jev sees and which calls are asked](JEV.md#model-routing-what-jev-sees-and-which-calls-are-asked) for the full behavior and the provider check

---

## Knowledge Work Context

`omc km on|off|auto|status` stores the work context of a project (`<omc root>/state/work-context.json`): dev, knowledge or auto. The keyword hook adds a short note for document work (research, writing, analysis) only when the switch is on. The switch is off by default and is set in the `env` block of `settings.json`:

```json
{ "env": { "OMC_KNOWLEDGE_MODE": "1" } }
```

| Variable | Default | Behavior |
|----------|---------|----------|
| `OMC_KNOWLEDGE_MODE` | unset | Set to `1`; only this value turns the switch on, `true` does not. While it is unset, the hook reads neither the stored mode nor the project files and adds no note. While it is set, the hook reads the stored mode and, when the prompt terms do not decide, lists the project's files (at most 500, two directory levels, dot directories and `node_modules` skipped) to choose between code and document work. |

The note is a fixed block of at most 520 bytes. It names the agent roles to use for document work and asks for sources. It is given once per session, and again after a confident dev reading in that session. `omc km status` prints the stored mode and whether the switch is on.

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
