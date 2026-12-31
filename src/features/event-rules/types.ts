export type RuleEvent = 'pr-merged' | 'ci-passed' | 'ci-failed' | 'issue-opened';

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
