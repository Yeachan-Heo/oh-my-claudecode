import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { recordCrash } from '../../scripts/lib/crash-log.cjs';
import { crashReportCommand, listCrashGroups } from '../cli/commands/crash.js';
import { CRASH_RULES } from '../../scripts/lib/crash-sanitize.mjs';

const ISSUE_URL = 'https://github.com/example/repo/issues/7';
const SAVED = ['PATH', 'GH_STUB_LOG', 'GH_STUB_LIST', 'OMC_CRASH_LOG_DIR', 'OMC_CRASH_REPO'] as const;

let directory: string;
let stubLog: string;
let logDir: string;
let savedEnv: Record<string, string | undefined>;
let signature: string;

function ghCalls(): string[][] {
  if (!existsSync(stubLog)) return [];
  return readFileSync(stubLog, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]);
}

function createCalls(): string[][] {
  return ghCalls().filter((args) => args[0] === 'issue' && args[1] === 'create');
}

beforeEach(() => {
  savedEnv = Object.fromEntries(SAVED.map((key) => [key, process.env[key]]));
  directory = mkdtempSync(join(tmpdir(), 'omc-crash-report-'));
  const bin = join(directory, 'bin');
  mkdirSync(bin);
  const stub = join(bin, 'gh');
  writeFileSync(stub, [
    '#!/usr/bin/env node',
    "const { appendFileSync } = require('node:fs');",
    'const args = process.argv.slice(2);',
    'appendFileSync(process.env.GH_STUB_LOG, JSON.stringify(args) + "\\n");',
    "if (args[0] === 'auth') process.exit(0);",
    "if (args[0] === 'issue' && args[1] === 'list') { process.stdout.write(process.env.GH_STUB_LIST || '[]'); process.exit(0); }",
    `if (args[0] === 'issue' && args[1] === 'create') { process.stdout.write('${ISSUE_URL}\\n'); process.exit(0); }`,
    'process.exit(1);',
  ].join('\n'));
  chmodSync(stub, 0o755);
  stubLog = join(directory, 'gh-calls.jsonl');
  logDir = join(directory, 'crash');
  process.env.PATH = `${bin}:${savedEnv.PATH ?? ''}`;
  process.env.GH_STUB_LOG = stubLog;
  delete process.env.GH_STUB_LIST;
  process.env.OMC_CRASH_LOG_DIR = logDir;
  process.env.OMC_CRASH_REPO = 'example/repo';
  recordCrash({ component: 'hook', hook: 'a.mjs', kind: 'exit-nonzero', exitCode: 3, message: 'boom' }, { OMC_CRASH_LOG: '1', OMC_CRASH_LOG_DIR: logDir });
  signature = listCrashGroups(process.env)[0].signature;
});

afterEach(() => {
  for (const key of SAVED) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(directory, { recursive: true, force: true });
});

describe('omc crash report', () => {
  it('without --confirm it prints the sanitized text and its sha256 and calls no gh command', () => {
    const result = crashReportCommand(signature, {});
    expect(result).toMatchObject({ status: 'preview' });
    if (result.status !== 'preview') return;
    expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.text).toContain('exit-nonzero');
    expect(ghCalls()).toEqual([]);
  });

  it('with a wrong confirmation it refuses and calls no gh command', () => {
    expect(crashReportCommand(signature, { confirm: '000000000000' })).toMatchObject({ status: 'wrong-confirm' });
    expect(ghCalls()).toEqual([]);
  });

  it('with the right confirmation it creates one issue and stores its address in the index', () => {
    const preview = crashReportCommand(signature, {});
    if (preview.status !== 'preview') throw new Error('no preview');
    const result = crashReportCommand(signature, { confirm: preview.sha256.slice(0, 12) });
    expect(result).toMatchObject({ status: 'reported', url: ISSUE_URL });
    expect(createCalls()).toHaveLength(1);
    expect(listCrashGroups(process.env)[0]).toMatchObject({ reported: true, issue_url: ISSUE_URL });
    expect(readFileSync(join(logDir, 'crash-index.json'), 'utf8')).toContain(ISSUE_URL);
  });

  it('the --body of the issue is the sanitized text: no e-mail, home path or internal address reaches GitHub', () => {
    recordCrash({ component: 'hook', hook: 'c.mjs', kind: 'exit-nonzero', exitCode: 3, message: 'failed at /home/jan/clients/acme/x.js for jan@example.com via 10.1.2.3' }, { OMC_CRASH_LOG: '1', OMC_CRASH_LOG_DIR: logDir });
    const target = listCrashGroups(process.env).find((group) => group.hook === 'c.mjs');
    if (!target) throw new Error('no group');
    const preview = crashReportCommand(target.signature, {});
    if (preview.status !== 'preview') throw new Error('no preview');
    expect(crashReportCommand(target.signature, { confirm: preview.sha256.slice(0, 12) })).toMatchObject({ status: 'reported' });
    const [create] = createCalls();
    expect(create).toBeDefined();
    const body = create[create.indexOf('--body') + 1];
    expect(body).toContain('[email]');
    expect(body).toContain('[ip]');
    expect(body).toContain('[path]');
    expect(body).not.toMatch(/jan|acme|clients|10\.1\.2\.3/);
    expect(create).toEqual(expect.arrayContaining(['--repo', 'example/repo']));
    expect(create[create.indexOf('--title') + 1]).toBe(`Hook crash: c.mjs exit-nonzero (${target.signature.slice(0, 12)})`);
  });

  it('an existing issue with the signature ends the command with its link and creates nothing', () => {
    process.env.GH_STUB_LIST = JSON.stringify([{ url: 'https://github.com/example/repo/issues/3' }]);
    const preview = crashReportCommand(signature, {});
    if (preview.status !== 'preview') throw new Error('no preview');
    const result = crashReportCommand(signature, { confirm: preview.sha256.slice(0, 12) });
    expect(result).toMatchObject({ status: 'existing', url: 'https://github.com/example/repo/issues/3' });
    expect(createCalls()).toEqual([]);
    // The address of the existing issue is stored, so the group reads as reported and the nudge stops.
    expect(listCrashGroups(process.env)[0]).toMatchObject({ reported: true, issue_url: 'https://github.com/example/repo/issues/3' });
  });

  it('a sanitizer refusal calls no gh command', () => {
    recordCrash({ component: 'hook', hook: 'b.mjs', kind: 'exit-nonzero', exitCode: 3, message: 'failed at /srv/work/y.js' }, { OMC_CRASH_LOG: '1', OMC_CRASH_LOG_DIR: logDir });
    const groups = listCrashGroups(process.env);
    const target = groups.find((group) => group.hook === 'b.mjs');
    if (!target) throw new Error('no group');
    const withoutPathRule = CRASH_RULES.filter((rule) => rule !== 'absolute-path');
    const result = crashReportCommand(target.signature, { confirm: '000000000000', rules: withoutPathRule });
    expect(result).toMatchObject({ status: 'refused' });
    expect(ghCalls()).toEqual([]);
  });

  it('without a gh command it prints the text for manual pasting and returns status manual with exit code 2', () => {
    const preview = crashReportCommand(signature, {});
    if (preview.status !== 'preview') throw new Error('no preview');
    process.env.PATH = join(directory, 'empty');
    mkdirSync(join(directory, 'empty'));
    const result = crashReportCommand(signature, { confirm: preview.sha256.slice(0, 12) });
    expect(result).toMatchObject({ status: 'manual', exitCode: 2 });
    if (result.status !== 'manual') return;
    expect(result.text).toContain('exit-nonzero');
  });
});
