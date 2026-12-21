// Variant C of the session audit: the bundle is sent to a fresh `claude` child through the shared
// launcher (scripts/provider/lib/claude-child.cjs) and its answer goes through the verdict script. The claude binary is a
// fake node script (OMC_CLAUDE_CHILD_BIN); the real claude is never started.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BUNDLE = fileURLToPath(new URL('../../scripts/session-audit-bundle.mjs', import.meta.url));
const ADVISOR = fileURLToPath(new URL('../../scripts/provider/provider-advisor.cjs', import.meta.url));
const SID = 'sess-child';
const ts = (n) => `2026-12-18T09:00:0${n}.000Z`;

// Fake claude: records its argv and the prompt on stdin, answers with the control token of the prompt.
// FAKE_VERDICT names the verdict word; FAKE_NO_TOKEN drops the token line.
const FAKE = `#!${process.execPath}
'use strict';
const fs = require('node:fs');
let stdin = '';
try { stdin = fs.readFileSync(0, 'utf8'); } catch { stdin = ''; }
fs.writeFileSync(process.env.FAKE_ARGV, JSON.stringify(process.argv.slice(2)));
fs.writeFileSync(process.env.FAKE_STDIN, stdin);
const m = /Control token: ([0-9a-f]{16})/.exec(stdin);
const token = m ? m[1] : 'none';
const lines = [
  process.env.FAKE_NO_TOKEN ? null : 'TOKEN: ' + token,
  'VERDICT: ' + (process.env.FAKE_VERDICT || 'REJECT'),
  'SUMMARY: The request was not carried out as stated.',
  'SOURCE: trace entry 0',
].filter(Boolean);
process.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: lines.join('\\n') }) + '\\n');
`;

let root;
let cfg;
let work;
let stateDir;
let fakeBin;

function env(extra = {}) {
  const base = { ...process.env, CLAUDE_CONFIG_DIR: cfg, HOME: root, NODE_ENV: 'test' };
  delete base.CLAUDE_PLUGIN_ROOT;
  delete base.OMC_CLAUDE_CHILD_BIN;
  return { ...base, OMC_STATE_DIR: stateDir, OMC_CLAUDE_CHILD_BIN: fakeBin, FAKE_ARGV: join(root, 'argv.json'), FAKE_STDIN: join(root, 'stdin.txt'), ...extra };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'audit-child-'));
  cfg = join(root, 'claude');
  work = join(root, 'work');
  stateDir = join(root, 'state');
  mkdirSync(work, { recursive: true });
  fakeBin = join(root, 'claude-fake.cjs');
  writeFileSync(fakeBin, FAKE);
  chmodSync(fakeBin, 0o755);
  const dir = join(cfg, 'projects', 'p');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${SID}.jsonl`), [
    JSON.stringify({ type: 'user', sessionId: SID, timestamp: ts(1), message: { role: 'user', content: 'Zrob to.' } }),
  ].join('\n') + '\n');
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function child(extraEnv = {}) {
  return spawnSync(process.execPath, [BUNDLE, '--session', SID, '--cwd', work, '--child'], { encoding: 'utf8', env: env(extraEnv), timeout: 120000 });
}

describe('session audit variant C (--child)', () => {
  it('sends the bundle to a fresh child with no session, no tools and no settings, and writes the verdict', () => {
    const r = child({ FAKE_VERDICT: 'REJECT' });
    expect(r.status, r.stderr).toBe(0);
    const summary = JSON.parse(r.stdout);
    expect(summary).toMatchObject({ status: 'ok', verdict: 'REJECT' });
    expect(readFileSync(summary.verdictPath, 'utf8')).toContain('VERDICT: REJECT');
    const argv = JSON.parse(readFileSync(join(root, 'argv.json'), 'utf8'));
    expect(argv).toContain('--no-session-persistence');
    expect(argv).toContain('--tools');
    expect(argv[argv.indexOf('--tools') + 1]).toBe('');
    const stdin = readFileSync(join(root, 'stdin.txt'), 'utf8');
    expect(stdin).toContain('<session-bundle>');
    expect(stdin).toContain('Zrob to.');
  });

  it('refuses a child answer without the control token: exit 3 and no verdict written', () => {
    rmSync(join(root, 'argv.json'), { force: true });
    const r = child({ FAKE_NO_TOKEN: '1' });
    expect(r.status).toBe(3);
    expect(JSON.parse(r.stdout)).toMatchObject({ status: 'invalid' });
  });

  it('normalizes a case-variant Path key and leaves only one PATH entry for the child', () => {
    const r = spawnSync(process.execPath, ['-e', `
      const { childEnv } = require(${JSON.stringify(join(dirname(ADVISOR), 'lib', 'claude-child.cjs'))});
      const path = ['/custom/bin', '/usr/bin'].join(${JSON.stringify(delimiter)});
      const lower = childEnv({ Path: path });
      const both = childEnv({ Path: '/legacy/bin', PATH: path });
      process.stdout.write(JSON.stringify({ lower, both, path }));
    `], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    const { lower, both, path } = JSON.parse(r.stdout);
    expect(Object.keys(lower).filter((key) => key.toUpperCase() === 'PATH')).toEqual(['PATH']);
    expect(lower.PATH).toBe(path);
    expect(Object.keys(both).filter((key) => key.toUpperCase() === 'PATH')).toEqual(['PATH']);
    expect(both.PATH).toBe(path);
  });

  it('resolves relative PATH candidates before spawning from the temporary cwd', () => {
    const fixture = join(root, 'relative-path-fixture');
    const tools = join(fixture, 'tools');
    mkdirSync(tools, { recursive: true });
    const executable = join(tools, 'claude');
    writeFileSync(executable, '#!/bin/sh\nexit 0\n');
    chmodSync(executable, 0o755);
    const r = spawnSync(process.execPath, ['-e', `
      const { childBinary } = require(${JSON.stringify(join(dirname(ADVISOR), 'lib', 'claude-child.cjs'))});
      process.stdout.write(childBinary({ PATH: 'tools:/usr/bin:/bin' }));
    `], { cwd: fixture, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe(executable);
  });

  it('the claude child for the audit has the same safe arguments as the advisor call', () => {
    const r = spawnSync(process.execPath, ['-e', `
      const { safeCallArgs } = require(${JSON.stringify(join(dirname(ADVISOR), 'lib', 'claude-child.cjs'))});
      process.stdout.write(JSON.stringify(safeCallArgs({ model: 'm', role: 'r' })));
    `], { encoding: 'utf8' });
    const args = JSON.parse(r.stdout);
    for (const flag of ['--no-session-persistence', '--disable-slash-commands', '--strict-mcp-config', '--permission-mode']) expect(args).toContain(flag);
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('plan');
    expect(existsSync(ADVISOR)).toBe(true);
  });
});
