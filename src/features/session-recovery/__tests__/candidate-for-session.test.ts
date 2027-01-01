import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  BOOT_CHANGE_TOLERANCE_SECONDS,
  hostnameNow,
  machineIdNow,
  recoverRecordPath,
  turnStatePath,
} from '../../../../scripts/lib/session-recover.mjs';
import { candidateForSession } from '../scan.js';

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const SESSION_ID = 'abc';
const RECORDED_BOOT = 1000;
const RESTARTED_BOOT = 5000;

interface Fixture {
  project: string;
  omcRoot: string;
}

function fixture(): Fixture {
  const base = mkdtempSync(join(realpathSync.native(tmpdir()), 'omc-candidate-for-session-'));
  roots.push(base);
  const project = join(base, 'project');
  const omcRoot = join(project, '.omc');
  mkdirSync(omcRoot, { recursive: true });
  return { project, omcRoot };
}

/** A session whose record names this machine, host name and a boot time, with a transcript that ends after the last answer. */
function seed(f: Fixture, record: Record<string, unknown> = {}, turn: 'started' | 'ended' = 'ended'): void {
  const transcriptPath = join(f.project, 't.jsonl');
  writeFileSync(transcriptPath, `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } })}\n`);
  const dir = join(f.omcRoot, 'state', 'sessions', SESSION_ID);
  mkdirSync(dir, { recursive: true });
  writeFileSync(recoverRecordPath(f.omcRoot, SESSION_ID), JSON.stringify({
    cwd: f.project,
    bootTime: RECORDED_BOOT,
    transcript_path: transcriptPath,
    permission_mode: 'default',
    pluginRoot: '/plugins/omc',
    configDir: '/config/claude',
    hostPid: 4242,
    hostStart: 'Tue Dec 22 09:00:00 2026',
    machineId: machineIdNow(),
    hostname: hostnameNow(),
    ...record,
  }));
  writeFileSync(turnStatePath(f.omcRoot, SESSION_ID), JSON.stringify({ state: turn }));
}

function candidate(f: Fixture, bootTime = RESTARTED_BOOT, sameMachine?: boolean) {
  return candidateForSession({ omcRoot: f.omcRoot, projectRoot: f.project, sessionId: SESSION_ID, bootTime, sameMachine });
}

describe('candidateForSession', () => {
  it('a session whose turn ended is a candidate after a restart, with the fields of its record', () => {
    const f = fixture();
    seed(f);
    expect(candidate(f)).toMatchObject({
      sessionId: SESSION_ID,
      kind: 'interrupted_turn',
      reason: 'boot-changed',
      bootTime: RECORDED_BOOT,
      projectRoot: f.project,
      omcRoot: f.omcRoot,
      cwd: f.project,
      transcriptPath: join(f.project, 't.jsonl'),
      permissionMode: 'default',
      pluginRoot: '/plugins/omc',
      configDir: '/config/claude',
    });
  });

  it('a started turn is a candidate too: the turn state is not checked', () => {
    const f = fixture();
    seed(f, {}, 'started');
    expect(candidate(f)).toMatchObject({ sessionId: SESSION_ID, reason: 'boot-changed' });
  });

  it('a record with another host name is null, and a candidate with sameMachine', () => {
    const f = fixture();
    seed(f, { hostname: 'other-host' });
    expect(candidate(f)).toBeNull();
    expect(candidate(f, RESTARTED_BOOT, true)).toMatchObject({ sessionId: SESSION_ID, reason: 'boot-changed' });
  });

  it('a record with another machine id is null, and a candidate with sameMachine', () => {
    const f = fixture();
    seed(f, { machineId: 'another-machine' });
    expect(candidate(f)).toBeNull();
    expect(candidate(f, RESTARTED_BOOT, true)).toMatchObject({ sessionId: SESSION_ID });
  });

  it('the same boot time as the record is null, whatever the host', () => {
    const f = fixture();
    seed(f);
    expect(candidate(f, RECORDED_BOOT)).toBeNull();
    expect(candidate(f, RECORDED_BOOT, true)).toBeNull();
  });

  it('a boot time within the tolerance of the record is null: the machine did not restart', () => {
    const f = fixture();
    seed(f);
    expect(candidate(f, RECORDED_BOOT + BOOT_CHANGE_TOLERANCE_SECONDS)).toBeNull();
  });

  it('a session without a record is null', () => {
    const f = fixture();
    expect(candidate(f)).toBeNull();
  });
});
