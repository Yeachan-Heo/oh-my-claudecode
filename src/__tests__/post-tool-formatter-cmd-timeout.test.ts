import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(join(__dirname, '..', '..'));
const FORMATTER_PATH = join(REPO_ROOT, 'scripts', 'lib', 'formatter.mjs');

interface FormatResult {
  changed: boolean;
  formatter: string | null;
  errors: string[];
}
interface FormatterModule {
  formatAfterEdit(input: { filePath: string; cwd: string; config: unknown; budgetMs?: number }): Promise<FormatResult>;
}

let formatter: FormatterModule;
let base: string;

beforeAll(async () => {
  formatter = (await import(pathToFileURL(FORMATTER_PATH).href)) as FormatterModule;
});

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'formatter-cmd-timeout-'));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

// process.kill with signal 0 sends nothing: it throws when no process with that id is running.
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilStopped(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (!isRunning(pid)) return true;
    await new Promise((done) => setTimeout(done, 100));
  }
  return false;
}

// Runs only on Windows: a real .cmd file that starts a node child. When the budget runs out, the formatter must end the .cmd and
// the child together, so the child is not running any more.
describe.skipIf(process.platform !== 'win32')('formatter time limit with a real .cmd tool on Windows', () => {
  it('ends the .cmd tool and the child it started at the budget', async () => {
    const proj = join(base, 'proj');
    write(join(proj, 'a.txt'), 'text\n');
    const pidFile = join(base, 'child.pid');
    const childScript = join(base, 'child.cjs');
    write(childScript, `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`);
    const tool = join(base, 'slow-tool.cmd');
    write(tool, `@echo off\r\n"${process.execPath}" "${childScript}"\r\n`);

    const started = Date.now();
    const result = await formatter.formatAfterEdit({
      filePath: 'a.txt',
      cwd: proj,
      config: { slow: { command: [tool, '$FILE'], extensions: ['.txt'] } },
      budgetMs: 3_000,
    });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(result).toEqual({ changed: false, formatter: null, errors: [expect.stringMatching(/^slow: /)] });
    expect(readFileSync(join(proj, 'a.txt'), 'utf8')).toBe('text\n');

    expect(existsSync(pidFile), 'the child started before the budget ran out').toBe(true);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(await waitUntilStopped(pid)).toBe(true);
  }, 60_000);
});
