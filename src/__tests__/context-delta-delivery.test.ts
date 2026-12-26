import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// @ts-expect-error Standalone hook runtime source is intentionally JavaScript-only.
import { approveContextBaselines, bumpContextEpoch, deliverContext } from '../../scripts/lib/context-delivery.mjs';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const STAGE_PROMPT = `[WORKFLOW STAGE] Stage two of the plan. ${'Check every item against the brief and report the gaps. '.repeat(20)}`;

let stateRoot = '';
let session = '';

beforeEach(() => {
  stateRoot = mkdtempSync(join(tmpdir(), 'omc-context-delta-'));
  session = 's1';
});

afterEach(() => {
  rmSync(stateRoot, { recursive: true, force: true });
});

const deliver = (fixed: string, key = 'stage') => deliverContext({ stateRoot, session, key, fixed }) as Promise<string>;
const sessionStateDir = (sessionId = session) => join(stateRoot, 'state', 'sessions', sessionId);
const measureRows = () =>
  readFileSync(join(sessionStateDir(), 'context-delivery.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { epoch: number; key: string; bytes: number; sha256: string });

describe('deliverContext', () => {
  it('delivers the full text first, then a reminder of 135 to 220 bytes after the baseline is approved', async () => {
    expect(await deliver(STAGE_PROMPT)).toBe(STAGE_PROMPT);
    await approveContextBaselines({ stateRoot, session });
    const reminder = await deliver(STAGE_PROMPT);
    const bytes = Buffer.byteLength(reminder, 'utf8');
    expect(bytes).toBeGreaterThanOrEqual(135);
    expect(bytes).toBeLessThanOrEqual(220);
    expect(reminder).toContain(sha256(STAGE_PROMPT).slice(0, 8));
  });

  it('keeps session state apart when two valid ids share their first 80 characters', async () => {
    const first = `${'s'.repeat(80)}-a`;
    const second = `${'s'.repeat(80)}-b`;
    session = first;
    expect(await deliver(STAGE_PROMPT)).toBe(STAGE_PROMPT);
    await approveContextBaselines({ stateRoot, session });
    expect(await deliverContext({ stateRoot, session: second, key: 'stage', fixed: STAGE_PROMPT }) as string).toBe(STAGE_PROMPT);
    expect(await deliver(STAGE_PROMPT)).toMatch(/unchanged since the last turn/);
  });

  it('sends the full text again when one character changed', async () => {
    await deliver(STAGE_PROMPT);
    await approveContextBaselines({ stateRoot, session });
    const changed = STAGE_PROMPT.replace('Stage two', 'Stage 2');
    expect(await deliver(changed)).toBe(changed);
  });

  it('sends the full text when no event came between two deliveries', async () => {
    await deliver(STAGE_PROMPT);
    expect(await deliver(STAGE_PROMPT)).toBe(STAGE_PROMPT);
  });

  it('sends the full text after a SessionStart compact or clear', async () => {
    await deliver(STAGE_PROMPT);
    await approveContextBaselines({ stateRoot, session });
    await bumpContextEpoch({ stateRoot, session, source: 'compact' });
    expect(await deliver(STAGE_PROMPT)).toBe(STAGE_PROMPT);
    await approveContextBaselines({ stateRoot, session });
    await bumpContextEpoch({ stateRoot, session, source: 'clear' });
    expect(await deliver(STAGE_PROMPT)).toBe(STAGE_PROMPT);
  });

  it('sends the full text when a newer compaction record is in the compaction spool of the Jev log', async () => {
    // The compaction module writes its records to <Jev log dir>/compaction-spool; the Jev log dir is set inside the state root.
    const previous = process.env.OMC_JEV_LOG_DIR;
    process.env.OMC_JEV_LOG_DIR = join(stateRoot, 'jev-log');
    try {
      await deliver(STAGE_PROMPT);
      await approveContextBaselines({ stateRoot, session });
      const future = new Date(Date.now() + 60_000);
      // A record under the state root is not the compaction module's spool, so it does not count.
      const wrongSpool = join(stateRoot, 'state', 'compaction-spool');
      mkdirSync(wrongSpool, { recursive: true });
      const wrongRecord = join(wrongSpool, `${session}--old.json`);
      writeFileSync(wrongRecord, '{}');
      utimesSync(wrongRecord, future, future);
      expect(await deliver(STAGE_PROMPT)).toMatch(/unchanged since the last turn/);
      await approveContextBaselines({ stateRoot, session });
      const spool = join(stateRoot, 'jev-log', 'compaction-spool');
      mkdirSync(spool, { recursive: true });
      const record = join(spool, `${session}--x.json`);
      writeFileSync(record, '{}');
      utimesSync(record, future, future);
      expect(await deliver(STAGE_PROMPT)).toBe(STAGE_PROMPT);
    } finally {
      if (previous === undefined) delete process.env.OMC_JEV_LOG_DIR;
      else process.env.OMC_JEV_LOG_DIR = previous;
    }
  });

  it('sends the full text when a compaction record is written between two Stops before the baseline approval', async () => {
    const previous = process.env.OMC_JEV_LOG_DIR;
    process.env.OMC_JEV_LOG_DIR = join(stateRoot, 'jev-log');
    try {
      await deliver(STAGE_PROMPT);
      const spool = join(stateRoot, 'jev-log', 'compaction-spool');
      mkdirSync(spool, { recursive: true });
      const record = join(spool, `${session}--between.json`);
      writeFileSync(record, '{}');
      // The record is written in real time, between the Stop that delivered and the next Stop that approves.
      const written = new Date();
      utimesSync(record, written, written);
      await approveContextBaselines({ stateRoot, session });
      expect(await deliver(STAGE_PROMPT)).toBe(STAGE_PROMPT);
    } finally {
      if (previous === undefined) delete process.env.OMC_JEV_LOG_DIR;
      else process.env.OMC_JEV_LOG_DIR = previous;
    }
  });

  it('reads the compaction spool from the default Jev log dir when OMC_JEV_LOG_DIR is unset', async () => {
    const previous = process.env.OMC_JEV_LOG_DIR;
    delete process.env.OMC_JEV_LOG_DIR;
    session = 'default-spool';
    const record = join(homedir(), '.omc', 'state', 'jev', 'compaction-spool', `${session}--default.json`);
    try {
      await deliver(STAGE_PROMPT);
      await approveContextBaselines({ stateRoot, session });
      mkdirSync(dirname(record), { recursive: true });
      writeFileSync(record, '{}');
      const future = new Date(Date.now() + 60_000);
      utimesSync(record, future, future);
      expect(await deliver(STAGE_PROMPT)).toBe(STAGE_PROMPT);
    } finally {
      rmSync(record, { force: true });
      if (previous === undefined) delete process.env.OMC_JEV_LOG_DIR;
      else process.env.OMC_JEV_LOG_DIR = previous;
    }
  });

  it('sends the full text when the stored full text is damaged', async () => {
    await deliver(STAGE_PROMPT);
    await approveContextBaselines({ stateRoot, session });
    const file = join(sessionStateDir(), `${sha256(STAGE_PROMPT)}.txt`);
    expect(existsSync(file)).toBe(true);
    writeFileSync(file, 'damaged');
    expect(await deliver(STAGE_PROMPT)).toBe(STAGE_PROMPT);
  });

  it('stores the full text with owner-only permissions', async () => {
    await deliver(STAGE_PROMPT);
    const file = join(sessionStateDir(), `${sha256(STAGE_PROMPT)}.txt`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('writes one measurement row per delivery with the epoch, the key, the bytes and the hash', async () => {
    await deliver(STAGE_PROMPT, 'workflow-stage');
    expect(measureRows()).toEqual([
      { epoch: 0, key: 'workflow-stage', bytes: Buffer.byteLength(STAGE_PROMPT, 'utf8'), sha256: sha256(STAGE_PROMPT) },
    ]);
  });

  it('raises the epoch on every SessionStart compact and clear, so the rows carry a growing epoch', async () => {
    await deliver(STAGE_PROMPT);
    await bumpContextEpoch({ stateRoot, session, source: 'clear' });
    await deliver(STAGE_PROMPT);
    await bumpContextEpoch({ stateRoot, session, source: 'compact' });
    await deliver(STAGE_PROMPT);
    expect(measureRows().map((row) => row.epoch)).toEqual([0, 1, 2]);
  });
});

/* The Stop and SessionStart hooks as subprocesses: the wiring of the delta delivery, not only the module. */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const RALPH_IMPERATIVE = 'Work is NOT done. Continue working.';
const RALPH_CANCEL = 'When FULLY complete (after Architect verification), run /oh-my-claudecode:cancel to cleanly exit ralph mode and clean up all state files. If cancel fails, retry with /oh-my-claudecode:cancel --force.';
const RALPH_FIXED = `${RALPH_IMPERATIVE}\n${RALPH_CANCEL}`;
const RALPH_PROMPT = 'finish the phase';
const ON = { OMC_CONTEXT_DELTA: '1' };
const OFF = {};

describe('OMC_CONTEXT_DELTA wiring in the Stop and SessionStart hooks', () => {
  let fixtureRoot = '';
  let projectDir = '';
  let homeDir = '';
  let omcStateDir = '';

  beforeEach(() => {
    fixtureRoot = mkdtempSync(join(tmpdir(), 'omc-context-delta-hooks-'));
    projectDir = join(fixtureRoot, 'project');
    homeDir = join(fixtureRoot, 'home');
    omcStateDir = join(fixtureRoot, 'state');
    for (const dir of [projectDir, homeDir, join(omcStateDir, 'non-git')]) mkdirSync(dir, { recursive: true });
  });

  afterEach(() => {
    rmSync(fixtureRoot, { recursive: true, force: true });
  });

  // Same layout as the context-text hook tests: a non-git project keeps its state under <state dir>/non-git.
  function runHook(script: string, input: Record<string, unknown>, extraEnv: Record<string, string>): Record<string, unknown> {
    const env: Record<string, string> = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^(OMC_|CLAUDE|ANTHROPIC_|CODEX|DISABLE_OMC)/i.test(key)),
    ) as Record<string, string>;
    Object.assign(env, {
      HOME: homeDir,
      USERPROFILE: homeDir,
      CLAUDE_CONFIG_DIR: join(homeDir, '.claude'),
      OMC_STATE_DIR: omcStateDir,
      OMC_JEV_LOG_DIR: join(omcStateDir, 'jev-log'),
    }, extraEnv);
    const result = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', script)], {
      encoding: 'utf8',
      env,
      cwd: projectDir,
      input: JSON.stringify({ cwd: projectDir, ...input }),
      timeout: 55000,
    });
    expect(result.status, `exit status of ${script}, stderr: ${result.stderr}`).toBe(0);
    return JSON.parse(result.stdout.trim()) as Record<string, unknown>;
  }

  function writeRalphState(sessionId: string): void {
    const dir = join(omcStateDir, 'non-git', 'state', 'sessions', sessionId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'ralph-state.json'), JSON.stringify({
      active: true,
      prompt: RALPH_PROMPT,
      iteration: 1,
      max_iterations: 100,
      session_id: sessionId,
      last_checked_at: new Date().toISOString(),
    }));
  }

  const stopReason = (sessionId: string, env: Record<string, string>): string => {
    const out = runHook('persistent-mode.mjs', { hook_event_name: 'Stop', session_id: sessionId, stop_hook_active: false }, env);
    expect(out.decision).toBe('block');
    return String(out.reason ?? '');
  };

  const sessionStart = (sessionId: string, source: string, env: Record<string, string>): void => {
    runHook('session-start.mjs', { hook_event_name: 'SessionStart', session_id: sessionId, source }, env);
  };

  // The imperative line always goes out in full; the reminder covers the exit sentence only.
  const reminderOf = (fixed: string) => new RegExp(
    `^\\[RALPH LOOP - ITERATION \\d+/100\\] Work is NOT done\\. Continue working\\.\\n\\[ralph unchanged since the last turn, sha ${sha256(fixed).slice(0, 8)}; full text: [^\\]]+\\]\\nTask: ${RALPH_PROMPT}$`,
  );

  // A named autopilot workflow on its first stage, laid out as the Stop hook reads it (the same shape the stop-progress tests write).
  function writeWorkflowState(sessionId: string): string {
    const transcript = join(homeDir, '.claude', 'projects', `${sessionId}.jsonl`);
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, '');
    const st = statSync(transcript, { bigint: true });
    const descriptor = { descriptorVersion: 1, profileVersion: 1, stages: ['ralplan', 'execution'], workflowName: 'release-flow' };
    const now = new Date().toISOString();
    const stages = descriptor.stages.map((id, i) => ({ id, status: i === 0 ? 'active' : 'pending', iterations: 0, ...(i === 0 ? { startedAt: now } : {}) }));
    const boundary = { transcriptPath: transcript, transcriptRoot: dirname(transcript), transcriptBasename: `${sessionId}.jsonl`, sessionId, byteOffset: 0, fileIdentity: { device: Number(st.dev), inode: Number(st.ino), size: 0, mtimeNs: st.mtimeNs.toString(), ctimeNs: st.ctimeNs.toString(), contentSha256: sha256('') } };
    const state = { active: true, mode: 'autopilot', prompt: 'ship the release', phase: 'ralplan', directory: projectDir, project_path: projectDir, session_id: sessionId, workflowRunId: '11111111-1111-4111-8111-111111111111', started_at: now, updated_at: now, last_checked_at: now, workflow: { ...descriptor, profileHash: sha256(JSON.stringify(descriptor)) }, pipelineTracking: { stages, currentStageIndex: 0, trackingRevision: 0, activationBoundary: boundary, completionObservations: [] } };
    const dir = join(omcStateDir, 'non-git', 'state', 'sessions', sessionId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'autopilot-state.json'), JSON.stringify(state));
    return transcript;
  }

  const workflowStopReason = (sessionId: string, transcript: string, env: Record<string, string>): string => {
    const out = runHook('persistent-mode.mjs', { hook_event_name: 'Stop', session_id: sessionId, stop_hook_active: false, transcript_path: transcript, last_assistant_message: '' }, env);
    expect(out.decision).toBe('block');
    return String(out.reason ?? '');
  };

  it('sends a repeated workflow stage prompt as a reminder with the switch on and in full with it off', () => {
    const on = 'delta-workflow-on';
    const onTranscript = writeWorkflowState(on);
    const first = workflowStopReason(on, onTranscript, ON);
    expect(first).not.toMatch(/unchanged since the last turn/);
    const second = workflowStopReason(on, onTranscript, ON);
    expect(second).toMatch(/^\[AUTOPILOT WORKFLOW\] Stage not complete\. Continue the stage\. Its full instruction is in the file named below; read it if it is not in your context\.\n\[workflow-stage:11111111-1111-4111-8111-111111111111:ralplan unchanged since the last turn, sha [0-9a-f]{8}; full text: .+\]$/);

    const off = 'delta-workflow-off';
    const offTranscript = writeWorkflowState(off);
    const offFirst = workflowStopReason(off, offTranscript, OFF);
    expect(workflowStopReason(off, offTranscript, OFF)).toBe(offFirst);
    expect(offFirst).not.toMatch(/unchanged since the last turn/);
  });

  it('keeps the ralph Stop text byte for byte with the switch unset', () => {
    writeRalphState('delta-off');
    expect(stopReason('delta-off', OFF)).toBe(`[RALPH LOOP - ITERATION 2/100] ${RALPH_FIXED}\nTask: ${RALPH_PROMPT}`);
    expect(stopReason('delta-off', OFF)).toBe(`[RALPH LOOP - ITERATION 3/100] ${RALPH_FIXED}\nTask: ${RALPH_PROMPT}`);
  });

  it('sends the ralph text in full first and a reminder on the next Stop, with the switch on', () => {
    writeRalphState('delta-on');
    expect(stopReason('delta-on', ON)).toBe(`[RALPH LOOP - ITERATION 2/100] ${RALPH_FIXED}\nTask: ${RALPH_PROMPT}`);
    expect(stopReason('delta-on', ON)).toMatch(reminderOf(RALPH_CANCEL));
  });

  it('sends the ralph text in full again after a SessionStart compact, and keeps the reminder after startup', () => {
    writeRalphState('delta-epoch');
    stopReason('delta-epoch', ON);
    expect(stopReason('delta-epoch', ON)).toMatch(reminderOf(RALPH_CANCEL));
    sessionStart('delta-epoch', 'startup', ON);
    expect(stopReason('delta-epoch', ON)).toMatch(reminderOf(RALPH_CANCEL));
    sessionStart('delta-epoch', 'compact', ON);
    expect(stopReason('delta-epoch', ON)).toBe(`[RALPH LOOP - ITERATION 5/100] ${RALPH_FIXED}\nTask: ${RALPH_PROMPT}`);
  });

  it('sends the ralph text in full when a compaction spool record arrives between two Stops', () => {
    const session = 'delta-spool-between';
    writeRalphState(session);
    expect(stopReason(session, ON)).toBe(`[RALPH LOOP - ITERATION 2/100] ${RALPH_FIXED}\nTask: ${RALPH_PROMPT}`);
    const spool = join(omcStateDir, 'jev-log', 'compaction-spool');
    mkdirSync(spool, { recursive: true });
    writeFileSync(join(spool, `${session}--between.json`), '{}');
    expect(stopReason(session, ON)).toBe(`[RALPH LOOP - ITERATION 3/100] ${RALPH_FIXED}\nTask: ${RALPH_PROMPT}`);
  });

  it('raises the epoch of the Stop state root at a SessionStart compact, and only with the switch on', () => {
    const epochFile = join(omcStateDir, 'non-git', 'state', 'sessions', 'delta-bump', 'context-delivery-state.json');
    sessionStart('delta-bump', 'compact', OFF);
    expect(existsSync(epochFile)).toBe(false);
    sessionStart('delta-bump', 'compact', ON);
    expect(JSON.parse(readFileSync(epochFile, 'utf8')).epoch).toBe(1);
  });

  it('sends the full ralph text when the delta state cannot be written, so the Stop still continues the loop', () => {
    writeRalphState('delta-broken');
    // A directory where the delta state file belongs: the delivery throws, and the Stop answers with the full text.
    mkdirSync(join(omcStateDir, 'non-git', 'state', 'sessions', 'delta-broken', 'context-delivery-state.json'));
    expect(stopReason('delta-broken', ON)).toBe(`[RALPH LOOP - ITERATION 2/100] ${RALPH_FIXED}\nTask: ${RALPH_PROMPT}`);
  });
});
