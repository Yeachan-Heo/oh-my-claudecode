import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { CLASSIFY_LIMIT, rewritableVerdicts } from '../features/session-history-search/discover.js';

// Fake rtk on PATH: `rtk rewrite -- <command>` logs the command and exits 3 for "git status", "ls -la" and cmd-* commands, 0 with the command
// printed back for same-* and 0 with no output for silent-*, 1 otherwise.
function fakeRtk(log: string): string {
  return `#!/bin/sh
printf '%s\\n' "$3" >> "${log}"
case "$3" in
  "git status"|"ls -la"|cmd-*) echo "rtk $3"; exit 3 ;;
  slow-*) sleep 5; exit 0 ;;
  same-*) echo "$3"; exit 0 ;;
  silent-*) exit 0 ;;
  *) exit 1 ;;
esac
`;
}

function call(command: string, resultBytes: number): { command: string; resultBytes: number } {
  return { command, resultBytes };
}

let root: string;
let log: string;
let savedPath: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-discover-classify-'));
  log = join(root, 'rtk-calls.log');
  const bin = join(root, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'rtk'), fakeRtk(log));
  chmodSync(join(bin, 'rtk'), 0o755);
  savedPath = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${savedPath ?? ''}`;
});

afterEach(() => {
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function rtkLog(): string[] {
  return existsSync(log) ? readFileSync(log, 'utf-8').split('\n').filter(Boolean) : [];
}

// The fake rtk is a #!/bin/sh script: it cannot run on Windows, where these tests would find no usable rtk.
describe.skipIf(process.platform === 'win32')('rewritableVerdicts', () => {
  it('keeps a command whose rtk answer failed as null, not as not rewritable', () => {
    // The heavier command is asked first; the slow one outlives the rtk timeout, so its answer is missing.
    const verdicts = rewritableVerdicts([call('git status', 10), call('slow-one', 5)]);
    expect(verdicts?.get('git status')).toBe(true);
    expect(verdicts?.get('slow-one')).toBeNull();
  }, 60000);

  it('gives the other commands their answers when the heaviest command has none', () => {
    // rtk is installed, so one missing answer must not turn every verdict into null.
    const verdicts = rewritableVerdicts([call('slow-one', 10), call('git status', 5)]);
    expect(verdicts).not.toBeNull();
    expect(verdicts?.get('slow-one')).toBeNull();
    expect(verdicts?.get('git status')).toBe(true);
  }, 60000);

  it('never sends a command with a secret placeholder to rtk and counts it as not rewritable', () => {
    const command = 'curl -H {{omc-secret:TOKEN}} https://example.test';
    const verdicts = rewritableVerdicts([call(command, 4000), call('echo hi', 5)]);
    expect(verdicts?.get(command)).toBe(false);
    expect(rtkLog()).not.toContain(command);
  });

  it('marks a command rtk rewrites as rewritable and one it does not as not', () => {
    const verdicts = rewritableVerdicts([call('git status', 4000), call('echo hi', 5)]);
    expect(verdicts?.get('git status')).toBe(true);
    expect(verdicts?.get('echo hi')).toBe(false);
  });

  it('does not count an exit code 0 answer as a rewrite when the text is unchanged or missing', () => {
    const verdicts = rewritableVerdicts([call('same-cmd', 4000), call('silent-cmd', 5)]);
    expect(verdicts?.get('same-cmd')).toBe(false);
    expect(verdicts?.get('silent-cmd')).toBe(false);
  });

  it('asks rtk once per distinct command, heaviest first, and leaves out commands that already start with rtk', () => {
    const verdicts = rewritableVerdicts([
      call('echo hi', 5),
      call('git status', 4000),
      call('git status', 4000),
      call('rtk git log', 300),
    ]);
    expect(rtkLog()).toEqual(['git status', 'echo hi']);
    expect(verdicts?.has('rtk git log')).toBe(false);
  });

  it('asks rtk for at most CLASSIFY_LIMIT distinct commands, the heaviest ones', () => {
    const calls = Array.from({ length: CLASSIFY_LIMIT + 1 }, (_, index) => call(`cmd-${index}`, index));
    const verdicts = rewritableVerdicts(calls);
    expect(verdicts?.size).toBe(CLASSIFY_LIMIT);
    expect(verdicts?.has('cmd-0')).toBe(false);
    expect(verdicts?.get(`cmd-${CLASSIFY_LIMIT}`)).toBe(true);
    expect(rtkLog()).toHaveLength(CLASSIFY_LIMIT);
  }, 60000);

  it('returns null when rtk is not on PATH', () => {
    const empty = join(root, 'empty');
    mkdirSync(empty, { recursive: true });
    process.env.PATH = empty;
    expect(rewritableVerdicts([call('git status', 4000)])).toBeNull();
  });

  it('returns null when rtk is not on PATH and every command was skipped before rtk was asked', () => {
    const empty = join(root, 'empty');
    mkdirSync(empty, { recursive: true });
    process.env.PATH = empty;
    // A secret placeholder keeps the command away from rtk, so no answer of rtk is ever seen; only the probe can tell a missing rtk.
    expect(rewritableVerdicts([call('curl -H {{omc-secret:TOKEN}} https://example.test', 4000)])).toBeNull();
  });

  it('returns an empty map when every command already starts with rtk', () => {
    expect(rewritableVerdicts([call('rtk git log', 300)])).toEqual(new Map());
    expect(rtkLog()).toEqual([]);
  });
});
