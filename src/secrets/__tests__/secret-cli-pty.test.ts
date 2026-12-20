import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// `omc secret set NAME` reads the value from a terminal without echo. The test runs the command on a real pseudo-terminal
// (python3's pty module), waits for the prompt and types the value there. Skipped where python3 is not installed.
const ROOT = join(import.meta.dirname, '../../..');
const HAS_PYTHON = (() => {
  try {
    execFileSync('python3', ['-c', 'import pty'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const DRIVER = [
  'import os, pty, select, sys, time',
  'home, root, value = sys.argv[1], sys.argv[2], sys.argv[3]',
  "env = dict(os.environ, OMC_HOME=os.path.join(home, 'omc'), OMC_ENABLE_TOOLS='secrets', HOME=home)",
  "script = (\"import {secretCommand} from '\" + root + \"/src/cli/commands/secret.ts';\"",
  "  \"await secretCommand().parseAsync(['node','secret','set','STRIPE_KEY','--kind','env'],{from:'node'});\")",
  'pid, fd = pty.fork()',
  'if pid == 0:',
  '    os.chdir(root)',
  "    os.execvpe('node', ['node', '--import', 'tsx', '--input-type=module', '-e', script], env)",
  "out = b''",
  'def drain(limit):',
  '    global out',
  '    end = time.time() + limit',
  '    while time.time() < end:',
  '        r, _, _ = select.select([fd], [], [], 0.2)',
  '        if r:',
  '            try:',
  '                chunk = os.read(fd, 4096)',
  '            except OSError:',
  '                return',
  '            if not chunk:',
  '                return',
  '            out += chunk',
  'end = time.time() + 60',
  "while b'Value for' not in out and time.time() < end:",
  '    drain(0.5)',
  "os.write(fd, value.encode() + b'\\r')",
  'drain(30)',
  '_, status = os.waitpid(pid, 0)',
  'sys.stdout.buffer.write(out)',
  'sys.stdout.flush()',
  'sys.exit(os.waitstatus_to_exitcode(status))',
  '',
].join('\n');

describe.skipIf(!HAS_PYTHON)('omc secret set on a terminal', () => {
  it('stores the value with mode 0600 and never echoes it', () => {
    const home = mkdtempSync(join(tmpdir(), 'secret-pty-'));
    try {
      const value = 'sk-pty-typed-4242';
      const transcript = execFileSync('python3', ['-c', DRIVER, home, ROOT, value], { encoding: 'utf8', timeout: 120_000 });
      expect(transcript).toContain('Value for STRIPE_KEY');
      expect(transcript).not.toContain(value);
      const storeFile = join(home, 'omc', 'secrets', 'store.json');
      expect(statSync(storeFile).mode & 0o777).toBe(0o600);
      const stored = JSON.parse(readFileSync(storeFile, 'utf8')) as { entries: Array<{ name: string; value: string }> };
      expect(stored.entries.find((entry) => entry.name === 'STRIPE_KEY')?.value).toBe(value);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 150_000);
});
