/**
 * report_stuck (OMC_REPORT_STUCK=1, src/tools/stuck-tools.ts): one row per call in the session's stuck-reports.jsonl, a category
 * outside the list is refused, the detail is cut to 300 characters at a word boundary, and the tool is registered in the
 * standalone registry only with the switch (OMC_DISABLE_TOOLS=stuck-report hides it again).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { getOmcRoot, getSessionStateDir } from '../lib/worktree-paths.js';
import { stuckReportTool } from '../tools/stuck-tools.js';
import { formatNotification } from '../notifications/formatter.js';

const SAVED_ENV = { OMC_STATE_DIR: process.env.OMC_STATE_DIR, OMC_SESSION_ID: process.env.OMC_SESSION_ID, OMC_REPORT_STUCK: process.env.OMC_REPORT_STUCK };
let stateDir: string;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'stuck-tools-'));
  process.env.OMC_STATE_DIR = stateDir;
  process.env.OMC_SESSION_ID = 's1';
  delete process.env.OMC_REPORT_STUCK;
});

afterEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
  for (const [name, value] of Object.entries(SAVED_ENV)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  vi.resetModules();
});

const reportsPath = () => join(getSessionStateDir('s1'), 'stuck-reports.jsonl');
const rowsOf = (path: string) => readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line));

describe('report_stuck handler', () => {
  it('answers Recorded. and writes one row with the category', async () => {
    const result = await stuckReportTool.handler({ category: 'looping', detail: 'x' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toBe('Recorded.');
    const rows = rowsOf(reportsPath());
    expect(rows).toHaveLength(1);
    expect(rows[0].category).toBe('looping');
    expect(rows[0].detail).toBe('x');
  });

  it('refuses a category outside the list and writes nothing', async () => {
    const result = await stuckReportTool.handler({ category: 'bogus' });
    expect(result.isError).toBe(true);
    expect(existsSync(reportsPath())).toBe(false);
  });

  it('cuts a 400-character detail to at most 300 characters at a word boundary', async () => {
    const detail = 'word '.repeat(80).trim();
    await stuckReportTool.handler({ category: 'missing_context', detail });
    const kept = rowsOf(reportsPath())[0].detail as string;
    expect(kept.length).toBeLessThanOrEqual(300);
    expect(kept.length).toBeGreaterThan(290);
    expect(detail.startsWith(kept)).toBe(true);
    expect(detail[kept.length]).toBe(' ');
  });

  it('cuts one unbroken token of 400 characters to 300 characters', async () => {
    await stuckReportTool.handler({ category: 'task_failure', detail: 'a'.repeat(400) });
    expect(rowsOf(reportsPath())[0].detail).toBe('a'.repeat(300));
  });

  it('records without a session id in the global state dir, because the MCP server gets no OMC_SESSION_ID', async () => {
    delete process.env.OMC_SESSION_ID;
    const result = await stuckReportTool.handler({ category: 'looping', detail: 'no id' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toBe('Recorded.');
    const rows = rowsOf(join(getOmcRoot(), 'state', 'stuck-reports.jsonl'));
    expect(rows).toHaveLength(1);
    expect(rows[0].category).toBe('looping');
    expect(rows[0].detail).toBe('no id');
    // The fallback row names the process that started the server, so two sessions in one project can be told apart.
    expect(rows[0].ppid).toBe(process.ppid);
    expect(existsSync(getSessionStateDir('s1'))).toBe(false);
  });
});

describe('report_stuck registration', () => {
  async function loadRegistry() {
    vi.resetModules();
    return import('../mcp/tool-registry.js');
  }

  it('is not in the standalone registry without OMC_REPORT_STUCK=1', async () => {
    const registry = await loadRegistry();
    expect(registry.allTools.map((t) => t.name)).not.toContain('report_stuck');
  });

  it('is in the standalone registry with OMC_REPORT_STUCK=1', async () => {
    process.env.OMC_REPORT_STUCK = '1';
    const registry = await loadRegistry();
    expect(registry.allTools.map((t) => t.name)).toContain('report_stuck');
  });

  it('OMC_DISABLE_TOOLS=stuck-report hides it from the ListTools response', async () => {
    process.env.OMC_REPORT_STUCK = '1';
    const registry = await loadRegistry();
    expect(registry.buildListToolsResponse('stuck-report').tools.map((t) => t.name)).not.toContain('report_stuck');
    expect(registry.buildListToolsResponse().tools.map((t) => t.name)).toContain('report_stuck');
  });
});

describe('agent-stuck message', () => {
  it('names the category and the detail', () => {
    const text = formatNotification({
      event: 'agent-stuck',
      sessionId: 's1',
      message: '',
      timestamp: '2026-12-18T00:00:00.000Z',
      stuckReport: { category: 'looping', detail: 'same grep twice' },
    });
    expect(text).toContain('looping');
    expect(text).toContain('same grep twice');
  });
});
