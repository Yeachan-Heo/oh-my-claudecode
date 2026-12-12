// Tests of the command line of scripts/release-boundary.mjs: the option names come from the command line, so an option
// named like an Object property (__proto__, constructor, toString) is an option of its own. It is reported as unknown or
// as a duplicate, never dropped. Each case runs the script in a child process; the options are checked before any release
// check starts, so no git repository or network is needed.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SCRIPT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'scripts', 'release-boundary.mjs');

function run(args: string[]) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  return { status: r.status, stderr: r.stderr };
}

describe('release-boundary.mjs command line: option names', () => {
  it('an option named __proto__ is an unknown option, not a silently dropped one', () => {
    const r = run(['assert-trigger', '--tag', 'v1.2.3', '--sha', 'abc', '--__proto__', 'X']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('release-boundary: unknown option --__proto__');
  });

  it.each(['constructor', 'toString'])('an option named %s is an unknown option', (name) => {
    const r = run(['assert-trigger', '--tag', 'v1.2.3', '--sha', 'abc', `--${name}`, 'X']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`release-boundary: unknown option --${name}`);
  });

  it('a repeated option named __proto__ is a duplicate', () => {
    const r = run(['assert-trigger', '--tag', 'v1.2.3', '--__proto__', 'a', '--__proto__', 'b']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('release-boundary: invalid or duplicate option: --__proto__');
  });

  it('an option named __proto__ without a value is refused like any other option', () => {
    const r = run(['assert-trigger', '--tag', 'v1.2.3', '--__proto__']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('release-boundary: option --__proto__ requires a value');
  });

  it('control: the known options reach the check, and a missing one is named', () => {
    const missing = run(['assert-trigger', '--tag', 'v1.2.3']);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('release-boundary: missing required option --sha');
    const reached = run(['assert-trigger', '--tag', '1.2.3', '--sha', 'abc']);
    expect(reached.status).toBe(1);
    expect(reached.stderr).toContain('release-boundary: tag must be the canonical v1.2.3 form');
  });
});
