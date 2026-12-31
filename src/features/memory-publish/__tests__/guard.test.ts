/**
 * What the publish queue lets out: off-record sessions, masking, the security policy and the public boundary.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setOffRecord } from '../../../../scripts/lib/off-record-gate.mjs';
import { drainPublishQueue, type PublishSink } from '../drain.js';
import { enqueuePublish, listPublishQueue, publishQueueDir, readPublishEntry, type PublishEntry } from '../queue.js';

vi.mock('../drainer.js', async importOriginal => ({ ...(await importOriginal<typeof import('../drainer.js')>()), startPublishDrain: () => {} }));

let project: string;
let home: string;

function entry(overrides: Partial<PublishEntry> = {}): Omit<PublishEntry, 'sinks'> {
  return { project, key: 'auth.md', kind: 'wiki', title: 'Auth', body: 'Body', tags: [], sources: [], created: '2026-12-18T00:00:00.000Z', ...overrides };
}

const queued = (): PublishEntry[] => listPublishQueue(project).map(name => readPublishEntry(publishQueueDir(project), name)!);

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), 'omc-publish-guard-'));
  home = mkdtempSync(join(tmpdir(), 'omc-publish-guard-home-'));
  execFileSync('git', ['init', '-q', project]);
  vi.stubEnv('OMC_MEMORY_PUBLISH', '1');
  vi.stubEnv('OMC_MEMORY_PUBLISH_OBSIDIAN_VAULT', '/unused/vault');
  vi.stubEnv('OMC_MEMORY_PUBLISH_GBRAIN', '1');
  vi.stubEnv('OMC_MEMORY_PUBLISH_EXCLUDE', '');
  vi.stubEnv('OMC_JEV_LOG_DIR', home);
  vi.stubEnv('OMC_HOME', join(home, 'omc'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', home);
  vi.stubEnv('CLAUDE_CODE_SESSION_ID', '');
  vi.stubEnv('OMC_SECURITY', '');
  vi.stubEnv('OMC_PUBLIC_BOUNDARY', '');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(project, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe('publish guard', () => {
  it('queues nothing of an off-record session, the current one or one named as a source', () => {
    vi.stubEnv('OMC_OFF_RECORD', '1');
    setOffRecord({ sessionId: 'session-off', offRecord: true });
    enqueuePublish(project, [entry({ sources: ['session-off'] })]);
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'session-off');
    enqueuePublish(project, [entry()]);
    expect(queued()).toEqual([]);
  });

  it('does not send an entry queued before its source was switched off-record, and logs why', async () => {
    enqueuePublish(project, [entry({ key: 'held.md', sources: ['session-late'] }), entry({ key: 'kept.md' })]);
    vi.stubEnv('OMC_OFF_RECORD', '1');
    setOffRecord({ sessionId: 'session-late', offRecord: true });
    const sent: string[] = [];
    const logs: string[] = [];
    const sinkNamed = (name: 'obsidian' | 'gbrain'): PublishSink => ({
      name,
      async publish(item) {
        sent.push(`${name}:${item.key}`);
        return { kind: 'done' };
      },
    });
    const report = await drainPublishQueue(project, [sinkNamed('obsidian'), sinkNamed('gbrain')], {
      sleep: async () => {},
      log: line => logs.push(line),
    });
    expect(sent.sort()).toEqual(['gbrain:kept.md', 'obsidian:kept.md']);
    expect(logs).toHaveLength(2);
    expect(logs).toEqual(expect.arrayContaining([expect.stringContaining('obsidian skipped held.md: it must not leave this computer')]));
    expect(logs).toEqual(expect.arrayContaining([expect.stringContaining('gbrain skipped held.md: it must not leave this computer')]));
    expect(report.skipped).toBe(2);
    expect(listPublishQueue(project)).toEqual([]);
  });

  it('writes the queue with private blocks removed and secrets masked, and holds an entry with a secret in its title', () => {
    const token = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`;
    enqueuePublish(project, [entry({ body: `key ${token} <private>inner</private> end` }), entry({ key: 'b.md', title: token })]);
    expect(queued()).toHaveLength(1);
    const text = readFileSync(join(publishQueueDir(project), listPublishQueue(project)[0]), 'utf8');
    expect(text).not.toContain(token);
    expect(text).not.toContain('inner');
  });

  it('leaves only the local vault under the policy that keeps data on this machine', () => {
    vi.stubEnv('OMC_SECURITY', 'strict');
    enqueuePublish(project, [entry()]);
    expect(queued().map(item => item.sinks)).toEqual([['obsidian']]);
  });

  it('queues nothing when the public boundary rules cannot be read', () => {
    writeFileSync(join(home, '.omc-config.json'), '{');
    vi.stubEnv('OMC_PUBLIC_BOUNDARY', '1');
    enqueuePublish(project, [entry()]);
    expect(queued()).toEqual([]);
  });
});
