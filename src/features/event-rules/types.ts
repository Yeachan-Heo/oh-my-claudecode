export type RuleEvent = 'pr-merged' | 'ci-passed' | 'ci-failed' | 'issue-opened';

/**
 * A row of rule-runs.jsonl. `copying` is written before the copy of an edit session (and before the spawn of a read one). `spawning`
 * is written right before claude is started: a run with a spawning row may have started claude, unless a `done` row with
 * `spawned: false` closes it. `started` is written once claude has spawned, with its pid and start identity. `done` closes the run
 * that `copying`, `spawning` or `started` opened; `spawned` is false when claude never started. `failed` closes an event that did not
 * start: its run had only a spawning row, or it expired in the queue after 24 h. Rule rows carry `ruleId`, which the rules are
 * compared by; `rule` is the name, and `subject` (such as `#12`) is the pull request or commit, for display.
 */
export type RuleRow =
  | { type: 'copying'; at: string; run: string; ruleId: string; rule: string; key: string; subject: string }
  | { type: 'spawning'; at: string; run: string; ruleId: string; rule: string; key: string; subject: string }
  | {
      type: 'started';
      at: string;
      run: string;
      ruleId: string;
      rule: string;
      key: string;
      subject: string;
      title: string;
      sessionId: string;
      cwd: string;
      worktree: string | null;
      pid: number | null;
      start: string | null;
    }
  | { type: 'done'; at: string; run: string; ok: boolean; costUsd?: number; reason: string | null; spawned: boolean }
  | { type: 'truncated'; at: string; repo: string; kind: RuleEvent }
  | { type: 'failed'; at: string; ruleId: string; rule: string; key: string; subject: string; reason: string };

/** rule-status.json: the repositories whose last read failed, with the reason and its time. */
export interface RuleStatus {
  readonly repos: Record<string, { readonly error: string; readonly at: string }>;
}

export interface EventRule {
  id: string;
  name: string;
  repo: string;
  on: RuleEvent;
  filter: { pr?: number; author?: string; label?: string; branch?: string; title?: string };
  prompt: string;
  target:
    | { kind: 'session'; sessionId: string }
    | {
        kind: 'new';
        cwd: string;
        access: 'read' | 'edit';
        remote?: string;
        commands: string[];
        maxUsd: number;
        model?: string;
        claude: string;
      };
  maxRunsPerDay: number;
  enabled: boolean;
  enabledAt?: string;
}

export interface RepoEvent {
  key: string;
  kind: RuleEvent;
  number: number | null;
  title: string;
  url: string;
  author: string | null;
  labels: string[];
  branch: string | null;
  sha: string | null;
  at: string;
}
