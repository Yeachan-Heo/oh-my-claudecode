import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { cleanupTransientState } from '../index.js';
import { getOmcRoot } from '../../../lib/worktree-paths.js';

const DAY = 24 * 3600 * 1000;
const chart = { title: 't', rows: [{ label: 'a', value: 1 }] };

let tmp: string;
let sessions: string;

function writeMetric(session: string, key: string, ageMs: number): string {
  const dir = path.join(sessions, session, 'metrics');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${key}.json`);
  fs.writeFileSync(file, JSON.stringify({ version: 1, agent: key, updated_at: Date.now(), charts: [chart] }));
  const when = new Date(Date.now() - ageMs);
  fs.utimesSync(file, when, when);
  return file;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'omc-report-metric-session-end-'));
  const directory = path.join(tmp, 'project');
  fs.mkdirSync(directory, { recursive: true });
  vi.stubEnv('OMC_STATE_DIR', path.join(tmp, 'central'));
  sessions = path.join(getOmcRoot(directory), 'state', 'sessions');
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('session end: report_metric files', () => {
  it('removes the metrics of the ending session and files older than 14 days of the others', () => {
    const endingFile = writeMetric('ending', 'main', 0);
    const staleFile = writeMetric('other', 'a1', 15 * DAY);
    const freshFile = writeMetric('other', 'main', DAY);
    cleanupTransientState(path.join(tmp, 'project'), 'ending');
    expect(fs.existsSync(endingFile)).toBe(false);
    expect(fs.existsSync(path.join(sessions, 'ending', 'metrics'))).toBe(false);
    expect(fs.existsSync(staleFile)).toBe(false);
    expect(fs.existsSync(freshFile)).toBe(true);
  });
});
