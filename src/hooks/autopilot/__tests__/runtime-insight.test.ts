import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';

import { formatAutopilotRuntimeInsight } from '../runtime-insight.js';
import { writeHudState } from '../../../hud/state.js';

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf-8');
}

describe('formatAutopilotRuntimeInsight', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(process.cwd(), '.tmp-runtime-insight-'));
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it('limits team blocker scans to teams owned by the active session', () => {
    writeJson(join(cwd, '.omc/state/team/session-a-team/manifest.json'), {
      schema_version: 2,
      name: 'session-a-team',
      task: 'session-a task',
      leader: { session_id: 'session-A', worker_id: 'leader-a', role: 'leader' },
      created_at: new Date().toISOString(),
    });
    writeJson(join(cwd, '.omc/state/team/session-a-team/tasks/task-1.json'), {
      id: '1',
      subject: 'task 1',
      description: 'broken dependency',
      status: 'pending',
      depends_on: ['999'],
      created_at: new Date().toISOString(),
    });
    writeJson(join(cwd, '.omc/state/team/session-a-team/workers/worker-1/status.json'), {
      state: 'blocked',
      reason: 'waiting on scoped issue',
      updated_at: new Date().toISOString(),
    });

    writeJson(join(cwd, '.omc/state/team/session-b-team/manifest.json'), {
      schema_version: 2,
      name: 'session-b-team',
      task: 'session-b task',
      leader: { session_id: 'session-B', worker_id: 'leader-b', role: 'leader' },
      created_at: new Date().toISOString(),
    });
    writeJson(join(cwd, '.omc/state/team/session-b-team/tasks/task-7.json'), {
      id: '7',
      subject: 'task 7',
      description: 'foreign dependency',
      status: 'pending',
      depends_on: ['404'],
      created_at: new Date().toISOString(),
    });
    writeJson(join(cwd, '.omc/state/team/session-b-team/workers/worker-9/status.json'), {
      state: 'failed',
      reason: 'foreign failure',
      updated_at: new Date().toISOString(),
    });

    writeHudState(
      {
        timestamp: new Date().toISOString(),
        backgroundTasks: [
          {
            id: 'bg-1',
            description: 'verify scoped runtime insight',
            status: 'running',
            startedAt: new Date().toISOString(),
            agentType: 'executor',
          },
        ],
      },
      cwd,
      'session-A',
    );

    const insight = formatAutopilotRuntimeInsight(cwd, 'session-A');

    expect(insight).toContain('[session-a-team] task-1 depends on missing task ids [999]');
    expect(insight).toContain('[session-a-team] worker-1 is blocked: waiting on scoped issue');
    expect(insight).not.toContain('session-b-team');
    expect(insight).not.toContain('foreign failure');
    expect(insight).toContain('Live progress:');
    expect(insight).toContain('running (executor): verify scoped runtime insight');
  });

  it('keeps legacy workspace-wide scanning when no session id is provided', () => {
    writeJson(join(cwd, '.omc/state/team/team-a/tasks/task-1.json'), {
      id: '1',
      subject: 'task 1',
      description: 'missing dep',
      status: 'pending',
      depends_on: ['2'],
      created_at: new Date().toISOString(),
    });
    writeJson(join(cwd, '.omc/state/team/team-b/workers/worker-2/status.json'), {
      state: 'failed',
      reason: 'global failure',
      updated_at: new Date().toISOString(),
    });

    const insight = formatAutopilotRuntimeInsight(cwd);

    expect(insight).toContain('[team-a] task-1 depends on missing task ids [2]');
    expect(insight).toContain('[team-b] worker-2 is failed: global failure');
  });

  it('redacts quoted, parenthesized, key-value, URI and forward-slash paths and the dependency and agent fields', () => {
    writeJson(join(cwd, '.omc/state/team/session-a-team/manifest.json'), {
      schema_version: 2,
      name: 'session-a-team',
      task: 'session-a task',
      leader: { session_id: 'session-A', worker_id: 'leader-a', role: 'leader' },
      created_at: new Date().toISOString(),
    });
    writeJson(join(cwd, '.omc/state/team/session-a-team/tasks/task-1.json'), {
      id: '1',
      subject: 'task 1',
      description: 'missing dependency under a private path',
      status: 'pending',
      depends_on: ['/home/alice/dep-id'],
      created_at: new Date().toISOString(),
    });
    writeJson(join(cwd, '.omc/state/team/session-a-team/workers/worker-1/status.json'), {
      state: 'failed',
      reason: "ENOENT: no such file or directory, open '/home/alice/.claude/projects/sess-1.jsonl'",
      updated_at: new Date().toISOString(),
    });
    writeJson(join(cwd, '.omc/state/team/session-a-team/workers/worker-2/status.json'), {
      state: 'blocked',
      reason: 'config error path=/root/.ssh/id_rsa (file:///home/alice/secret.env)',
      updated_at: new Date().toISOString(),
    });

    writeHudState(
      {
        timestamp: new Date().toISOString(),
        backgroundTasks: [
          {
            id: 'bg-1',
            description: 'failed reading C:/Users/alice/secrets.env',
            status: 'failed',
            startedAt: new Date().toISOString(),
            agentType: '/home/alice/transcript-agent',
          },
          {
            id: 'bg-2',
            description: 'reading /home/alice/run.log',
            status: 'running',
            startedAt: new Date().toISOString(),
            agentType: '/home/alice/runner',
          },
        ],
      },
      cwd,
      'session-A',
    );

    const insight = formatAutopilotRuntimeInsight(cwd, 'session-A');

    expect(insight).toContain('- [session-a-team] task-1 depends on missing task ids [[redacted-path]]');
    expect(insight).toContain("- [session-a-team] worker-1 is failed: ENOENT: no such file or directory, open '[redacted-path]");
    expect(insight).toContain('- [session-a-team] worker-2 is blocked: config error path=[redacted-path] ([redacted-path]');
    expect(insight).toContain('- background task failed ([redacted-path]): failed reading [redacted-path]');
    expect(insight).toContain('- running ([redacted-path]): reading [redacted-path]');
    expect(insight).not.toContain('alice');
    expect(insight).not.toContain('/root/.ssh');
    expect(insight).not.toContain('secret.env');
  });

  it('redacts paths with apostrophes, brackets, colon, home, and UNC prefixes', () => {
    writeJson(join(cwd, '.omc/state/team/team-c/tasks/task-9.json'), {
      id: '9',
      subject: 'task 9',
      description: 'missing dependencies under private paths',
      status: 'pending',
      depends_on: ['~/.ssh/id_rsa', '\\\\host\\share'],
      created_at: new Date().toISOString(),
    });
    writeJson(join(cwd, '.omc/state/team/team-c/workers/worker-a/status.json'), {
      state: 'blocked',
      reason: "failed at /Users/o'brien/app/[id]/page.tsx",
      updated_at: new Date().toISOString(),
    });
    writeJson(join(cwd, '.omc/state/team/team-c/workers/worker-b/status.json'), {
      state: 'failed',
      reason: 'open:/home/alice/.env',
      updated_at: new Date().toISOString(),
    });
    writeJson(join(cwd, '.omc/state/team/team-c/workers/worker-c/status.json'), {
      state: 'blocked',
      reason: 'cwd:/home/alice/proj',
      updated_at: new Date().toISOString(),
    });

    const insight = formatAutopilotRuntimeInsight(cwd);

    expect(insight).toContain('- [team-c] task-9 depends on missing task ids [[redacted-path], [redacted-path]]');
    expect(insight).toContain('- [team-c] worker-a is blocked: failed at [redacted-path]');
    expect(insight).toContain('- [team-c] worker-b is failed: open:[redacted-path]');
    expect(insight).toContain('- [team-c] worker-c is blocked: cwd:[redacted-path]');
    expect(insight).not.toContain('alice');
    expect(insight).not.toContain('brien');
    expect(insight).not.toContain('[id]');
    expect(insight).not.toContain('.ssh');
  });
});
