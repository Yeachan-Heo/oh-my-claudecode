import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

// The report names the missing package once, with the install command, when @ast-grep/napi is not installed anywhere the hook looks.
let tmp: string;
let savedTmp: string | undefined;
let log: MockInstance<typeof console.log>;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'omc-doctor-napi-'));
  savedTmp = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  log.mockRestore();
  vi.doUnmock('../../../features/enclosing-symbol/index.js');
  vi.resetModules();
  if (savedTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmp;
  rmSync(tmp, { recursive: true, force: true });
});

describe('omc doctor grep-context with @ast-grep/napi missing', () => {
  it('prints one line with the install command and no raw load error', async () => {
    vi.resetModules();
    vi.doMock('../../../features/enclosing-symbol/index.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../../features/enclosing-symbol/index.js')>()),
      astGrepStatus: () => ({
        available: false,
        reason: "Cannot find module '@ast-grep/napi'",
        notInstalled: true,
      }),
    }));
    const { doctorGrepContextCommand } = await import('../doctor-grep-context.js');

    expect(await doctorGrepContextCommand({ json: false })).toBe(0);

    const lines = log.mock.calls.map((call) => String(call[0])).join('\n').split('\n');
    const astLines = lines.filter((line) => line.startsWith('ast-grep:'));
    expect(astLines).toEqual([
      'ast-grep: @ast-grep/napi is not installed. Install it with: npm install -g @ast-grep/napi@0.31',
    ]);
  }, 20_000);
});
