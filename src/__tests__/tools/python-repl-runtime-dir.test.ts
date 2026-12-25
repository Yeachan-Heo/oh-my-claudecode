import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRuntimeDir } from '../../tools/python-repl/paths.js';

// Linux uses the literal /tmp as the fallback base, which a test must not touch. The fallback
// branch for other platforms uses os.tmpdir() and the same per-user helper, so this test selects
// that branch with a fake platform and points TMPDIR at a temporary directory.
describe('getRuntimeDir fallback', () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const originalTmpdir = process.env.TMPDIR;
  const originalXdg = process.env.XDG_RUNTIME_DIR;
  let base: string;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'omc-runtime-dir-')));
    process.env.TMPDIR = base;
    delete process.env.XDG_RUNTIME_DIR;
    Object.defineProperty(process, 'platform', { value: 'freebsd' });
  });

  afterEach(() => {
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
    if (originalTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTmpdir;
    if (originalXdg === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = originalXdg;
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  it.skipIf(process.platform === 'win32')('the fallback runtime dir is not a pre-existing world-writable directory', () => {
    // A directory another local user could have planted: the same per-user path, mode 0777.
    const planted = join(base, `omc-${String(process.getuid?.())}`, 'runtime');
    mkdirSync(planted, { recursive: true });
    chmodSync(planted, 0o777);

    const dir = getRuntimeDir();
    const mode = existsSync(dir) ? statSync(dir).mode & 0o777 : 0;

    expect(mode & 0o022, `runtime dir ${dir} is group/world writable (mode ${mode.toString(8)})`).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('refuses a symbolic link planted at the per-user path and leaves its target mode unchanged', () => {
    const target = join(base, 'victim');
    mkdirSync(target);
    chmodSync(target, 0o755);
    symlinkSync(target, join(base, `omc-${String(process.getuid?.())}`));

    expect(() => getRuntimeDir()).toThrow();
    expect(statSync(target).mode & 0o777).toBe(0o755);
  });
});
