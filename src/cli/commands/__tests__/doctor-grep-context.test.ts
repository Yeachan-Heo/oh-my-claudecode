import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { doctorGrepContextCommand } from '../doctor-grep-context.js';

let tmp: string;
let savedTmp: string | undefined;
let savedSwitch: string | undefined;
let log: MockInstance<typeof console.log>;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'omc-doctor-grep-'));
  savedTmp = process.env.TMPDIR;
  savedSwitch = process.env.OMC_GREP_CONTEXT;
  process.env.TMPDIR = tmp;
  delete process.env.OMC_GREP_CONTEXT;
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  log.mockRestore();
  if (savedTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmp;
  if (savedSwitch === undefined) delete process.env.OMC_GREP_CONTEXT;
  else process.env.OMC_GREP_CONTEXT = savedSwitch;
  rmSync(tmp, { recursive: true, force: true });
});

function printed(): string {
  return log.mock.calls.map((call) => String(call[0])).join('\n');
}

describe('omc doctor grep-context', () => {
  it('shows the last hook status from last.json', async () => {
    const dir = join(tmp, `omc-grep-context-${process.getuid?.() ?? 'user'}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'last.json'), JSON.stringify({ status: 'skipped-unsupported', at: 1 }));
    const code = await doctorGrepContextCommand({ json: false });
    expect(code).toBe(0);
    expect(printed()).toMatch(/^last: skipped-unsupported/m);
  });

  it('reports no last status before the hook ran', async () => {
    await doctorGrepContextCommand({ json: false });
    expect(printed()).toMatch(/^last: none/m);
  });

  it('shows the context switch as off by default', async () => {
    await doctorGrepContextCommand({ json: false });
    expect(printed()).toMatch(/^OMC_GREP_CONTEXT: off/m);
  });

  it('shows the context switch as on when OMC_GREP_CONTEXT is 1', async () => {
    process.env.OMC_GREP_CONTEXT = '1';
    await doctorGrepContextCommand({ json: false });
    expect(printed()).toMatch(/^OMC_GREP_CONTEXT: on/m);
  });

  it('prints one JSON object with the last status when json is set', async () => {
    const dir = join(tmp, `omc-grep-context-${process.getuid?.() ?? 'user'}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'last.json'), JSON.stringify({ status: 'annotated', at: 2 }));
    await doctorGrepContextCommand({ json: true });
    const parsed = JSON.parse(printed()) as { last: { status: string } | null };
    expect(parsed.last?.status).toBe('annotated');
  });
});
