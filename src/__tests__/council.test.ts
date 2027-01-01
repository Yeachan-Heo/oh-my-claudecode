import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { buildProviderEnv, shouldPipePromptViaStdin } from '../../scripts/lib/provider-args.mjs';
import { verifyGrounding } from '../../scripts/lib/council/grounding.mjs';
import { claudeOutputOf, diffSources, dispatch, maskDiff } from '../../scripts/lib/council/runner.mjs';
import { listOwned, type OwnedProcess } from '../../scripts/lib/owned-processes.mjs';
import { clearSecurityConfigCache } from '../lib/security-config.js';
import { councilCommand, councilRunStatus, startCouncilRun, waitCouncilRun } from '../cli/commands/council.js';

// Fake provider CLI, one file per provider name. It answers --version, logs start and end events to
// COUNCIL_STUB_LOG, reads the prompt from stdin (or the argument after -p, or the last argument), and answers by seat.
const STUB_SOURCE = [
  '#!/usr/bin/env node',
  "const fs = require('fs');",
  "const path = require('path');",
  'const name = path.basename(process.argv[1]);',
  'const argv = process.argv.slice(2);',
  "if (argv[0] === '--version' && process.env.COUNCIL_STUB_HANG_VERSION === name) { setTimeout(() => process.exit(0), 60000); return; }",
  "if (argv[0] === '--version') { process.stdout.write('stub\\n'); process.exit(0); }",
  'const emit = (ev) => fs.appendFileSync(process.env.COUNCIL_STUB_LOG, JSON.stringify(Object.assign({ bin: name, argv, t: Date.now() }, ev)) + "\\n");',
  "emit({ ev: 'start' });",
  "let input = '';",
  "process.stdin.setEncoding('utf8');",
  "process.stdin.on('data', (chunk) => { input += chunk; });",
  "process.stdin.on('end', () => {",
  "  const idx = argv.indexOf('-p');",
  "  const prompt = input || (idx >= 0 ? argv[idx + 1] : argv[argv.length - 1]) || '';",
  "  emit({ ev: 'prompt', prompt });",
  '  const seat = (/You are seat ([A-Z])/.exec(prompt) || [])[1];',
  '  setTimeout(() => {',
  '    if (seat && seat === process.env.COUNCIL_STUB_FAIL_SEAT) {',
  "      emit({ ev: 'end', code: 1 });",
  "      process.stderr.write('stub failure for seat ' + seat + '\\n');",
  '      process.exit(1);',
  '    }',
  "    if (prompt.includes('You are the council chair') && process.env.COUNCIL_STUB_CHAIR_FAIL === '1') {",
  "      emit({ ev: 'end', code: 1 });",
  "      process.stderr.write('stub chair failure\\n');",
  '      process.exit(1);',
  '    }',
  "    let text = 'Advice from the stub. See `src/service.ts:1` for the entry point.\\nVERDICT: APPROVE';",
  "    if (prompt.includes('You are the council chair')) {",
  "      text = 'Chair synthesis from the stub.\\nVERDICT: COMMENT';",
  '    } else if (seat && seat === process.env.COUNCIL_STUB_BAD_SEAT) {',
  "      text = 'Seat ' + seat + ' says `function nieistnieje()` exists.\\nVERDICT: COMMENT';",
  '    } else if (seat && seat === process.env.COUNCIL_STUB_EMPTY_SEAT) {',
  "      text = '';",
  "      process.stderr.write('stub empty answer for seat ' + seat + '\\n');",
  '    }',
  "    emit({ ev: 'end', code: 0 });",
  "    const answer = (process.env.COUNCIL_STUB_ANSWER && !prompt.includes('You are the council chair') ? process.env.COUNCIL_STUB_ANSWER : text) + '\\n';",
  "    if (argv.includes('--output-format') && argv[argv.indexOf('--output-format') + 1] === 'json') {",
  "      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: process.env.COUNCIL_STUB_JSON_ERROR === '1', result: answer, total_cost_usd: 0.25 }) + '\\n');",
  '    } else {',
  '      process.stdout.write(answer);',
  '    }',
  '    process.exit(0);',
  '  }, 300);',
  '});',
  '',
].join('\n');

function readJsonLines(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

// Largest number of stub processes alive at once, from the start and end events in the log.
function maxConcurrency(events: Array<Record<string, unknown>>): number {
  let running = 0;
  let max = 0;
  for (const event of events) {
    if (event.ev === 'start') running += 1;
    if (event.ev === 'end') running -= 1;
    max = Math.max(max, running);
  }
  return max;
}

describe('provider argument helpers used by omc council', () => {
  it('pipes multi-line and long codex prompts over stdin and keeps short ones in argv', () => {
    expect(shouldPipePromptViaStdin('codex', 'first line\nsecond line')).toBe(true);
    expect(shouldPipePromptViaStdin('codex', 'x'.repeat(501))).toBe(true);
    expect(shouldPipePromptViaStdin('codex', 'short task')).toBe(false);
  });

  it('strips Claude session markers for every provider and Rust variables for codex only', () => {
    const env = { CLAUDECODE: '1', CLAUDE_SESSION_ID: 's', RUST_LOG: 'debug', KEEP: 'yes' };
    expect(buildProviderEnv('claude', env)).toEqual({ RUST_LOG: 'debug', KEEP: 'yes' });
    expect(buildProviderEnv('codex', env)).toEqual({ KEEP: 'yes' });
  });
});

describe('council diff masking', () => {
  it('keeps ordinary code that names a key, a token or a password unchanged', () => {
    const diff = [
      'diff --git a/src/auth.ts b/src/auth.ts',
      '@@ -1,3 +1,4 @@',
      '+const key = item.id;',
      '+key: string;',
      '+if (token === expected) {',
      '-if (token == expected) {',
      ' const password = resolve(name);',
      '',
    ].join('\n');
    expect(maskDiff(diff)).toBe(diff);
  });

  const MARKERS = ['+', '-', ' '];
  // One hunk that changes one line of a file. The file name in the header decides the rules: .ts is source code, while .env, .yml and
  // .properties are configuration.
  const hunkOf = (file: string, line: string, marker = '+') =>
    `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n${marker}${line}\n`;
  const ORDINARY_LINES = [
    'const key = item.id;',
    'key: string;',
    'if (token === expected)',
    'authorization: string;',
    'cookie: req.headers.cookie,',
    'clearCookie: () => void;',
    'headers: { authorization: apiKey },',
    '// expects bearer authentication',
    '  publicKey: Uint8Array,',
    'token = response.oauth2_token',
    'apiKey: process.env.S3_KEY_ID,',
    'const key = item.sha256Value;',
    'const token = "a1";',
    'const token = "abcdefgh";',
    'const token = "12345678";',
  ];
  const GITHUB_TOKEN = `ghp_${'a1'.repeat(18)}`;
  // Each secret line of a source file with its secret value, which must go, and a name that must stay. A secret that is not quoted is
  // not in this list: the rules of source code do not mask it (a known limit, see skills/council/references/runner.md).
  const CODE_SECRET_LINES: Array<[string, string, string]> = [
    ['  API_KEY: "9f8a77c1d2e3"', '9f8a77c1d2e3', 'API_KEY'],
    ['const apiKey = "9f8a77c1d2e3";', '9f8a77c1d2e3', 'const apiKey'],
    ['const apiKey = `9f8a77c1d2e3`;', '9f8a77c1d2e3', 'const apiKey'],
    ['const apiKey = "9f8a77c1d2e3";\r', '9f8a77c1d2e3', 'const apiKey'],
    ['"client_secret": "Zq8vTr51xW",', 'Zq8vTr51xW', 'client_secret'],
    ['const google = "AIzaSyD9mKq3vT7xLp2wNc8rBh4YjE6uFgHs1Qa";', 'AIzaSyD9mKq3vT7xLp2wNc8rBh4YjE6uFgHs1Qa', 'const google'],
    [`login(user, ${GITHUB_TOKEN});`, GITHUB_TOKEN, 'login(user'],
    ["const apiKey = '9f8a77c1d2e3';", '9f8a77c1d2e3', 'const apiKey'],
    ['const cfg = { label: "user\'s key", apiKey: "9f8a77c1d2e3" };', '9f8a77c1d2e3', 'const cfg'],
    ['const url = "postgres://app:correcthorse@db.internal";', 'correcthorse', 'const url'],
    ['const cfg = { label: "user\'s key", apiKey: \'9f8a77c1d2e3\' };', '9f8a77c1d2e3', 'const cfg'],
  ];
  // Each secret line of a configuration file (.env, .yml, .properties) with its secret value, which must go, and a name that must stay.
  const CONFIG_SECRET_LINES: Array<[string, string, string, string]> = [
    ['.env', 'export DB_PASSWORD=Zq8vTr51xW', 'Zq8vTr51xW', 'DB_PASSWORD'],
    ['.env', 'DB_PASSWORD=P@ssw0rd!2024', 'P@ssw0rd!2024', 'DB_PASSWORD'],
    ['.env', 'DATABASE_URL=postgres://app:Sup3r!pw@db.internal/app', 'Sup3r!pw', 'DATABASE_URL'],
    ['.env', 'PASSWORD=correct-horse-battery', 'correct-horse-battery', 'PASSWORD'],
    ['config/app.yml', '  - POSTGRES_PASSWORD=Zq8vTr51xW', 'Zq8vTr51xW', 'POSTGRES_PASSWORD'],
    ['config/app.yml', '  password: "P@ssw0rd!2024"', 'P@ssw0rd!2024', 'password'],
    ['config/app.properties', 'aws_secret_access_key = wJalr7XUtnFEMI', 'wJalr7XUtnFEMI', 'aws_secret_access_key'],
  ];
  it.each(MARKERS.flatMap((marker) => ORDINARY_LINES.map((line): [string, string] => [marker, line])))(
    'keeps the line %j unchanged',
    (marker, line) => {
      const diff = hunkOf('src/auth.ts', line, marker);
      expect(maskDiff(diff)).toBe(diff);
    },
  );
  it.each(MARKERS.flatMap((marker) => CODE_SECRET_LINES.map(([line, secret, name]): [string, string, string, string] => [marker, line, secret, name])))(
    'masks the secret of the line %j and keeps its name',
    (marker, line, secret, name) => {
      const masked = maskDiff(hunkOf('src/auth.ts', line, marker));
      expect(masked).not.toContain(secret);
      expect(masked).toContain(name);
      expect(masked.split('\n')[4]?.[0]).toBe(marker);
    },
  );
  it.each(
    MARKERS.flatMap((marker) =>
      CONFIG_SECRET_LINES.flatMap(([file, line, secret, name]) =>
        ['', '\r'].map((cr): [string, string, string, string, string, string] => [marker, file, `${line}${cr}`, secret, name, cr]),
      ),
    ),
  )(
    'masks the secret of the configuration line %j and keeps its name and its CR',
    (marker, file, line, secret, name, cr) => {
      const masked = maskDiff(hunkOf(file, line, marker));
      expect(masked).not.toContain(secret);
      expect(masked).toContain(name);
      expect(masked.split('\n')[4]?.[0]).toBe(marker);
      expect(masked.split('\n')[4]?.endsWith(cr)).toBe(true);
    },
  );

  it('keeps the text BEGIN PRIVATE KEY without its END line unchanged', () => {
    const diff = 'diff --git a/src/auth.ts b/src/auth.ts\n@@ -1 +1 @@\n+const marker = "BEGIN PRIVATE KEY";\n+const next = 1;\n';
    expect(maskDiff(diff)).toBe(diff);
  });

  it('masks a real token in an added line', () => {
    const token = `ghp_${'a1'.repeat(18)}`;
    const masked = maskDiff(`@@ -1 +1 @@\n+const github = "${token}";\n`);
    expect(masked).not.toContain(token);
    expect(masked).toContain('const github = "ghp_');
  });

  it('masks the body of a private key block and keeps the lines after its END line', () => {
    const diff = [
      'diff --git a/src/keys.ts b/src/keys.ts',
      '@@ -0,0 +1,3 @@',
      '+-----BEGIN OPENSSH PRIVATE KEY-----',
      '+b3BlbnNzaC1rZXktdjEAAAAABG5vbmU',
      '+-----END OPENSSH PRIVATE KEY-----',
      '+const key = item.id;',
      '',
    ].join('\n');
    const masked = maskDiff(diff);
    expect(masked).not.toContain('b3BlbnNzaC');
    expect(masked).toContain('+const key = item.id;');
  });

  it('ends a private key block that has no END line at the end of its hunk', () => {
    const diff = [
      '@@ -1 +1 @@',
      '+-----BEGIN RSA PRIVATE KEY-----',
      '+MIIBOgIBAAJBAKj34GkxFhD90vcNLYLInFEX6Ppy1tPf9Cnzj4p4WGeKLs1Pt8Qu',
      'diff --git a/src/next.ts b/src/next.ts',
      '--- a/src/next.ts',
      '+++ b/src/next.ts',
      '@@ -1 +1 @@',
      '+const key = item.id;',
      '',
    ].join('\n');
    const masked = maskDiff(diff);
    expect(masked.split('\n')).toEqual([
      '@@ -1 +1 @@',
      '+-----BEGIN RSA PRIVATE KEY-----***',
      'diff --git a/src/next.ts b/src/next.ts',
      '--- a/src/next.ts',
      '+++ b/src/next.ts',
      '@@ -1 +1 @@',
      '+const key = item.id;',
      '',
    ]);
  });

  it('masks a configuration value after the range of a hunk header and keeps the range', () => {
    const diff = 'diff --git a/.env b/.env\n--- a/.env\n+++ b/.env\n@@ -7,7 +7,7 @@ DB_PASSWORD=Zq8vTr51xW\n';
    const masked = maskDiff(diff);
    expect(masked).not.toContain('Zq8vTr51xW');
    expect(masked).toContain('@@ -7,7 +7,7 @@ DB_PASSWORD=');
  });

  it('reads a file with no source extension as configuration and a source file as code', () => {
    const line = 'const key = item.id;';
    expect(maskDiff(hunkOf('Makefile', line))).toContain('key = ***');
    expect(maskDiff(hunkOf('src/auth.ts', line))).toContain(`+${line}`);
  });

  it('gives each file of the diff its own source, and marks the hunks of a documentation file as documentation', () => {
    const diff = maskDiff(
      'diff --git a/docs/notes.md b/docs/notes.md\n@@ -1 +1 @@\n+export function ok() {\ndiff --git a/src/auth.ts b/src/auth.ts\n@@ -1 +1 @@\n+const key = item.id;\n',
    );
    expect(diffSources(diff).map((source) => [source.name, source.doc])).toEqual([
      ['docs/notes.md', true],
      ['src/auth.ts', false],
    ]);
  });

  it('masks a configuration value on a line with a marker that starts with a range', () => {
    const masked = maskDiff(hunkOf('.env', '@@ token=Zq8vTr51xW @@'));
    expect(masked).not.toContain('Zq8vTr51xW');
    expect(masked.split('\n')[4]?.[0]).toBe('+');
  });

  it('reads each file of a diff on its own rules, in either order of the files', () => {
    const code = 'diff --git a/src/auth.ts b/src/auth.ts\n@@ -1 +1 @@\n+const key = item.id;\n';
    const env = 'diff --git a/.env b/.env\n@@ -1 +1 @@\n+password: correct-horse-battery\n';
    const codeThenEnv = maskDiff(code + env);
    expect(codeThenEnv).toContain('+const key = item.id;');
    expect(codeThenEnv).not.toContain('correct-horse-battery');
    const envThenCode = maskDiff(env + code);
    expect(envThenCode).toContain('+const key = item.id;');
    expect(envThenCode).not.toContain('correct-horse-battery');
  });

  const CONFIG_HEADERS: Array<[string, string]> = [
    ['a quoted name', 'diff --git "a/config/caf\\303\\251.yml" "b/config/caf\\303\\251.yml"'],
    ['a prefix other than a/ and b/', 'diff --git c/config/app.yml w/config/app.yml'],
  ];
  it.each(CONFIG_HEADERS)('gives a file with %s in its header the configuration rules after a code file', (_form, header) => {
    const code = 'diff --git a/src/auth.ts b/src/auth.ts\n@@ -1 +1 @@\n+const key = item.id;\n';
    const masked = maskDiff(`${code}${header}\n@@ -1 +1 @@\n+password: correct-horse-battery\n`);
    expect(masked).toContain('+const key = item.id;');
    expect(masked).not.toContain('correct-horse-battery');
  });

  it('names a quoted documentation file by its header, so its hunks are documentation', () => {
    const diff = [
      'diff --git "a/docs/przegl\\304\\205d.md" "b/docs/przegl\\304\\205d.md"',
      '--- "a/docs/przegl\\304\\205d.md"',
      '+++ "b/docs/przegl\\304\\205d.md"',
      '@@ -1 +1 @@',
      '+Use the flag OMC_COUNCIL_LIMIT_STEP to set it.',
      '',
    ].join('\n');
    expect(diffSources(diff).map((source) => source.doc)).toEqual([true]);
  });

  it('reads a rename as code only when both of its names are code files', () => {
    const diff = [
      'diff --git a/config/app.yml b/config/app.ts',
      'similarity index 80%',
      'rename from config/app.yml',
      'rename to config/app.ts',
      '--- a/config/app.yml',
      '+++ b/config/app.ts',
      '@@ -1 +1 @@',
      '-password: correct-horse-battery',
      '',
    ].join('\n');
    expect(maskDiff(diff)).not.toContain('correct-horse-battery');
  });

  it('keeps the code rules of a code file renamed to another code name', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/b.ts',
      'similarity index 90%',
      'rename from src/a.ts',
      'rename to src/b.ts',
      '--- a/src/a.ts',
      '+++ b/src/b.ts',
      '@@ -1 +1 @@',
      ' const key = item.id;',
      '',
    ].join('\n');
    expect(maskDiff(diff)).toBe(diff);
  });

  it('lets a quote of an ordinary added line pass the grounding check', () => {
    const text = maskDiff('diff --git a/src/auth.ts b/src/auth.ts\n@@ -1 +1 @@\n+const key = item.id;\n');
    const result = verifyGrounding('The seat reads `const key = item.id;` here.', {
      sources: [{ name: 'git diff', text, doc: false }],
    });
    expect(result.status).toBe('valid-grounded');
    expect(result.quotes.verified).toBe(1);
  });
});

describe('claude seat output', () => {
  const resultJson = (fields: Record<string, unknown>): string => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Advice.\nVERDICT: APPROVE', ...fields });

  it('gives the result text as the answer and total_cost_usd as the cost', () => {
    expect(claudeOutputOf(resultJson({ total_cost_usd: 0.25 }))).toEqual({ stdout: 'Advice.\nVERDICT: APPROVE', ok: true, costUsd: 0.25 });
  });

  it('keeps a long answer whole', () => {
    const long = 'x'.repeat(300_000);
    expect(claudeOutputOf(resultJson({ result: long, total_cost_usd: 0.1 })).stdout).toBe(long);
  });

  it('reads an error result as a failed call and keeps its cost', () => {
    expect(claudeOutputOf(resultJson({ is_error: true, result: 'Rate limited', total_cost_usd: 0.25 }))).toEqual({ stdout: 'Rate limited', ok: false, costUsd: 0.25 });
  });

  it('reads a result without a text result as a failed call', () => {
    expect(claudeOutputOf(JSON.stringify({ type: 'result', total_cost_usd: 0.1 }))).toEqual({ stdout: '', ok: false, costUsd: 0.1 });
  });

  it('leaves the cost out when total_cost_usd is missing, negative or not a number', () => {
    expect(claudeOutputOf(resultJson({})).costUsd).toBeUndefined();
    expect(claudeOutputOf(resultJson({ total_cost_usd: -1 })).costUsd).toBeUndefined();
    expect(claudeOutputOf(resultJson({ total_cost_usd: '0.1' })).costUsd).toBeUndefined();
  });

  it('keeps output that is not a JSON result as the answer, with no cost', () => {
    expect(claudeOutputOf('Advice.\nVERDICT: APPROVE\n')).toEqual({ stdout: 'Advice.\nVERDICT: APPROVE\n', ok: true, costUsd: undefined });
    expect(claudeOutputOf('{not json')).toEqual({ stdout: '{not json', ok: true, costUsd: undefined });
    expect(claudeOutputOf('{"a":1}')).toEqual({ stdout: '{"a":1}', ok: true, costUsd: undefined });
  });

  it('reads the last result message of a JSON array', () => {
    const output = JSON.stringify([{ type: 'system' }, { type: 'result', result: 'Done', total_cost_usd: 0.5 }]);
    expect(claudeOutputOf(output)).toEqual({ stdout: 'Done', ok: true, costUsd: 0.5 });
  });
});

describe('council grounding verifier', () => {
  const sources = [{ name: 'src/a.ts', text: 'export function ok() {\n  return 1;\n}\n', doc: false }];

  it('counts a code quote found in attached evidence as grounded', () => {
    const result = verifyGrounding('See `export function ok() {` in the file.', { sources });
    expect(result.status).toBe('valid-grounded');
    expect(result.quotes.verified).toBe(1);
  });

  it('rejects a fabricated code quote as invalid-ungrounded', () => {
    const result = verifyGrounding('It calls `function nieistnieje()` here.', { sources });
    expect(result.status).toBe('invalid-ungrounded');
    expect(result.quotes.failed).toBe(1);
  });

  it('treats a response with no checkable quote as valid-unverified', () => {
    const result = verifyGrounding('Looks fine. See `src/a.ts:1`.\nVERDICT: COMMENT', { sources });
    expect(result.status).toBe('valid-unverified');
  });

  it('pairs inline spans from the left, so a short span before a quote does not hide it', () => {
    const prose = verifyGrounding('`id` is unset (line 4); pass `db`', { sources });
    expect(prose.status).toBe('valid-unverified');
    expect(prose.quotes.failed).toBe(0);
    const fake = verifyGrounding('`id` and `function fake()` are used', { sources });
    expect(fake.status).toBe('invalid-ungrounded');
    expect(fake.quotes.failed).toBe(1);
  });

  it('rejects a response over 1 MiB as response_oversized', () => {
    const result = verifyGrounding('x'.repeat(1024 * 1024 + 1), { sources });
    expect(result.status).toBe('invalid-ungrounded');
    expect(result.reason).toBe('response_oversized');
  });

  it('marks an APPROVE without a grounded quote blind when grounded approval is required', () => {
    const result = verifyGrounding('no findings. VERDICT: APPROVE', { sources }, { requireGroundedApprove: true });
    expect(result.status).toBe('blind');
  });

  it('does not count a quote found only in documentation as grounding for APPROVE', () => {
    const docs = [{ name: 'docs/notes.md', text: 'export function ok() {\n', doc: true }];
    const result = verifyGrounding(
      'Reads `export function ok() {` today. VERDICT: APPROVE',
      { sources: docs },
      { requireGroundedApprove: true },
    );
    expect(result.status).toBe('blind');
  });

  it('skips quote checks when quote verification is off', () => {
    const result = verifyGrounding('It calls `function nieistnieje()` here.', { sources }, { quoteVerify: false });
    expect(result.status).toBe('valid-unverified');
  });
});

describe('council dispatch limit', () => {
  it.skipIf(process.platform === 'win32')('ends a seat at its limit even when a child it started keeps stdout open', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-council-kill-'));
    try {
      const bin = join(dir, 'codex');
      writeFileSync(bin, `#!/bin/sh\nsleep 60 &\necho $! > '${join(dir, 'child.pid')}'\nexit 0\n`, 'utf8');
      chmodSync(bin, 0o755);
      const started = Date.now();
      const result = await dispatch({
        provider: 'codex',
        prompt: 'first line\nsecond line',
        cwd: dir,
        env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH ?? ''}` },
        timeoutMs: 300,
      });
      expect(result.ok).toBe(false);
      expect(result.stderr).toContain('killed after 300 ms');
      expect(Date.now() - started).toBeLessThan(15_000);
      // The limit ends the seat's process group, so the child it started is gone too.
      const alive = (pid: number) => {
        try { process.kill(pid, 0); return true; } catch { return false; }
      };
      const childPid = Number(readFileSync(join(dir, 'child.pid'), 'utf8').trim());
      const deadline = Date.now() + 5_000;
      while (alive(childPid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(alive(childPid)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it.skipIf(process.platform === 'win32')('records a seat with the deadline of its limit, so an assessment can stop it later', async () => {
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-council-deadline-')));
    const savedHome = process.env.OMC_HOME;
    const savedSwitch = process.env.OMC_PROCESS_REGISTRY;
    try {
      const bin = join(home, 'codex');
      writeFileSync(bin, '#!/bin/sh\nsleep 1\necho answer\nexit 0\n', 'utf8');
      chmodSync(bin, 0o755);
      process.env.OMC_HOME = join(home, 'omc');
      process.env.OMC_PROCESS_REGISTRY = '1';
      const before = Date.now();
      const run = dispatch({
        provider: 'codex',
        prompt: 'hi',
        cwd: home,
        env: { ...process.env, PATH: `${home}${delimiter}${process.env.PATH ?? ''}` },
        timeoutMs: 60_000,
      });
      let seat: OwnedProcess | undefined;
      const deadline = Date.now() + 5_000;
      while (!seat && Date.now() < deadline) {
        seat = listOwned().processes.find((p) => p.kind === 'council');
        if (!seat) await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(seat).toBeDefined();
      const result = await run;
      expect(result.ok).toBe(true);
      const at = Date.parse(seat?.deadlineAt ?? '');
      expect(at).toBeGreaterThanOrEqual(before + 60_000);
      expect(at).toBeLessThanOrEqual(Date.now() + 60_000);
    } finally {
      if (savedHome === undefined) delete process.env.OMC_HOME;
      else process.env.OMC_HOME = savedHome;
      if (savedSwitch === undefined) delete process.env.OMC_PROCESS_REGISTRY;
      else process.env.OMC_PROCESS_REGISTRY = savedSwitch;
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('omc council run, wait and status', () => {
  let wd: string;
  let binDir: string;
  let stubLog: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    wd = mkdtempSync(join(tmpdir(), 'omc-council-'));
    binDir = join(wd, 'bin');
    stubLog = join(wd, 'stub.jsonl');
    mkdirSync(binDir, { recursive: true });
    for (const name of ['codex', 'gemini', 'claude']) {
      const path = join(binDir, name);
      writeFileSync(path, STUB_SOURCE, 'utf8');
      chmodSync(path, 0o755);
    }
    mkdirSync(join(wd, 'src'), { recursive: true });
    writeFileSync(join(wd, 'src', 'service.ts'), 'export const limit = 3;\n', 'utf8');
    writeFileSync(join(wd, 'src', 'big.ts'), 'export const base = 1;\n', 'utf8');
    savedEnv = { OMC_STATE_DIR: process.env.OMC_STATE_DIR, OMC_SECURITY: process.env.OMC_SECURITY };
    process.env.OMC_STATE_DIR = join(wd, 'state');
    clearSecurityConfigCache();
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    clearSecurityConfigCache();
    rmSync(wd, { recursive: true, force: true });
  });

  function councilEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    return {
      ...process.env,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
      OMC_COUNCIL: '1',
      OMC_COUNCIL_ROSTER: 'codex,gemini,claude',
      COUNCIL_STUB_LOG: stubLog,
      ...extra,
    };
  }

  async function runCouncil(env: NodeJS.ProcessEnv, task = 'review ./src/service.ts') {
    const start = await startCouncilRun({
      cwd: wd,
      env,
      task,
      contextFiles: [join(wd, 'src', 'service.ts')],
      argv: ['council', 'run', task],
    });
    expect(start.exitCode).toBe(0);
    const runDir = start.runDir as string;
    const waited = await waitCouncilRun({ runDir, timeoutSec: 60, pollMs: 100 });
    const summary = existsSync(join(runDir, 'summary.json'))
      ? (JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8')) as Record<string, any>)
      : undefined;
    return { start, waited, summary, runDir };
  }

  function promptsOf(): string[] {
    return readJsonLines(stubLog).filter((event) => event.ev === 'prompt').map((event) => String(event.prompt));
  }

  function git(args: string[]): void {
    const result = spawnSync('git', args, { cwd: wd, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  }

  it('tells every seat and the chair which text code quotes may come from', async () => {
    await runCouncil(councilEnv());
    const prompts = promptsOf();
    expect(prompts.length).toBe(10);
    expect(prompts.every((prompt) => prompt.includes('Quote code only in inline backticks'))).toBe(true);
  });

  it('does not ground an APPROVE with a code quote that appears only in the task', async () => {
    const { summary } = await runCouncil(
      councilEnv({ OMC_COUNCIL_REQUIRE_GROUNDED_APPROVE: '1', COUNCIL_STUB_ANSWER: 'Rename `retry(attempts) {` first.\nVERDICT: APPROVE' }),
      'rename `retry(attempts) {` in ./src/service.ts',
    );
    expect(summary?.quorum.valid).toBe(0);
    expect(summary?.seats[0].status).toBe('blind');
    expect(summary?.seats[0].grounding.reason).toBe('ungrounded_approve');
  });

  it('does not ground an APPROVE with a quote from a documentation file that is the only change of the round', async () => {
    git(['init', '-q']);
    mkdirSync(join(wd, 'docs'), { recursive: true });
    writeFileSync(join(wd, 'docs', 'notes.md'), 'Notes.\n', 'utf8');
    git(['add', 'docs/notes.md']);
    git(['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', 'base']);
    writeFileSync(join(wd, 'docs', 'notes.md'), 'Notes.\nconst step = OMC_COUNCIL_LIMIT_STEP;\n', 'utf8');
    const { summary } = await runCouncil(
      councilEnv({
        OMC_COUNCIL_REQUIRE_GROUNDED_APPROVE: '1',
        COUNCIL_STUB_ANSWER: 'The notes say `const step = OMC_COUNCIL_LIMIT_STEP;` here.\nVERDICT: APPROVE',
      }),
    );
    expect(summary?.quorum.valid).toBe(0);
    expect(summary?.seats[0].status).toBe('blind');
    expect(summary?.seats[0].grounding.reason).toBe('ungrounded_approve');
  });

  it('shows the working-tree diff to every seat and the chair, cut at the limit with a marker', async () => {
    git(['init', '-q']);
    git(['add', 'src/big.ts']);
    git(['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', 'base']);
    writeFileSync(join(wd, 'src', 'big.ts'), `export const base = 2; // DIFF_MARKER\n${'y'.repeat(300 * 1024)}\n`, 'utf8');
    await runCouncil(councilEnv());
    const prompts = promptsOf();
    expect(prompts.length).toBe(10);
    expect(prompts.every((prompt) => prompt.includes('DIFF_MARKER') && prompt.includes('[diff truncated: showing the first 262144 of'))).toBe(true);
  });

  it('does not show a working-tree diff larger than 16 MiB and says so', async () => {
    git(['init', '-q']);
    git(['add', 'src/big.ts']);
    git(['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', 'base']);
    writeFileSync(join(wd, 'src', 'big.ts'), `export const base = 2;\n${'z'.repeat(17 * 1024 * 1024)}\n`, 'utf8');
    await runCouncil(councilEnv());
    const prompts = promptsOf();
    expect(prompts.length).toBe(10);
    expect(prompts.every((prompt) => prompt.includes('[diff not shown: it is larger than 16777216 bytes]'))).toBe(true);
  }, 60_000);

  it('masks a private key in the working-tree diff before any provider sees it', async () => {
    git(['init', '-q']);
    git(['add', 'src/big.ts']);
    git(['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', 'base']);
    writeFileSync(
      join(wd, 'src', 'big.ts'),
      'export const base = 1;\n-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\n-----END PRIVATE KEY-----\n',
      'utf8',
    );
    await runCouncil(councilEnv());
    const prompts = promptsOf();
    expect(prompts.length).toBe(10);
    expect(prompts.every((prompt) => prompt.includes('-----BEGIN PRIVATE KEY-----') && !prompt.includes('MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7'))).toBe(true);
  });

  it('reads the diff of a source file as code when the repository sets diff.mnemonicPrefix', async () => {
    git(['init', '-q']);
    git(['config', 'diff.mnemonicPrefix', 'true']);
    git(['add', 'src/service.ts']);
    git(['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', 'base']);
    writeFileSync(join(wd, 'src', 'service.ts'), 'export const limit = 3;\nconst key = item.id;\n', 'utf8');
    await runCouncil(councilEnv());
    const prompts = promptsOf();
    expect(prompts.length).toBe(10);
    expect(prompts.every((prompt) => prompt.includes('+const key = item.id;') && !prompt.includes('key = ***'))).toBe(true);
  });

  it('stays off unless OMC_COUNCIL=1 is set', async () => {
    const env = councilEnv();
    delete env.OMC_COUNCIL;
    const start = await startCouncilRun({ cwd: wd, env, task: 'review it', contextFiles: [], argv: [] });
    expect(start.exitCode).toBe(1);
    expect(start.message).toContain('OMC_COUNCIL');
    expect(start.runDir).toBeUndefined();
  });

  it('drops a provider whose --version hangs from the roster when OMC_COUNCIL_ROSTER is unset', async () => {
    const env = councilEnv({ COUNCIL_STUB_HANG_VERSION: 'gemini' });
    delete env.OMC_COUNCIL_ROSTER;
    const start = await startCouncilRun({ cwd: wd, env, task: 'review it', contextFiles: [], argv: ['council', 'run'] });
    expect(start.exitCode).toBe(0);
    const runDir = start.runDir as string;
    const request = JSON.parse(readFileSync(join(runDir, 'request.json'), 'utf8')) as { roster: string[] };
    expect(request.roster).toEqual(['codex', 'claude']);
    await waitCouncilRun({ runDir, timeoutSec: 60, pollMs: 100 });
  }, 30_000);

  it('marks seat B blind for a fabricated quote and keeps quorum from the two valid seats', async () => {
    const { start, summary } = await runCouncil(councilEnv({ COUNCIL_STUB_BAD_SEAT: 'B' }));
    expect(summary?.run_id).toBe(start.runId);
    expect(summary?.command).toContain('council run');
    expect(summary?.status).toBe('partial');
    expect(summary?.quorum).toEqual({ met: true, valid: 2, blind_seats: ['B'] });
    const seatB = (summary?.seats as Array<Record<string, any>>).find((seat) => seat.seat === 'B');
    expect(seatB?.grounding.status).toBe('invalid-ungrounded');
    expect(seatB?.status).toBe('blind');
  });

  it('keeps the round when one provider fails and writes its stderr diagnostics', async () => {
    const { summary, runDir } = await runCouncil(councilEnv({ COUNCIL_STUB_FAIL_SEAT: 'C' }));
    expect(summary?.failed).toEqual(['C']);
    expect(summary?.quorum.valid).toBe(2);
    const stderrLog = readFileSync(join(runDir, 'stderr', 'C.log'), 'utf8');
    expect(stderrLog.trim().length).toBeGreaterThan(0);
  });

  it('keeps the round when one provider exits 0 with an empty answer', async () => {
    const { summary, runDir } = await runCouncil(councilEnv({ COUNCIL_STUB_EMPTY_SEAT: 'C' }));
    expect(summary?.status).toBe('partial');
    expect(summary?.failed).toEqual(['C']);
    expect(summary?.quorum).toEqual({ met: true, valid: 2, blind_seats: [] });
    expect(existsSync(join(runDir, 'chair.txt'))).toBe(true);
    expect(readFileSync(join(runDir, 'stderr', 'C.log'), 'utf8')).toContain('stub empty answer for seat C');
    const seatC = readJsonLines(join(runDir, 'usage.jsonl')).find((line) => line.seat === 'C' && line.phase === 'advice');
    expect(seatC?.ok).toBe(false);
  });

  it('reports partial, not complete, when every chair attempt fails', async () => {
    const { summary, runDir } = await runCouncil(councilEnv({ COUNCIL_STUB_CHAIR_FAIL: '1' }));
    expect(summary?.quorum).toEqual({ met: true, valid: 3, blind_seats: [] });
    expect(summary?.chair).toMatchObject({ seat: null, status: 'failed', attempts: 2 });
    expect(summary?.status).toBe('partial');
    expect(existsSync(join(runDir, 'chair.txt'))).toBe(false);
  });

  it('runs one call at a time for a single provider when its limit is 1', async () => {
    await runCouncil(councilEnv({ OMC_COUNCIL_ROSTER: 'codex,codex,codex', OMC_COUNCIL_PROVIDER_MAX_PARALLEL: '1' }));
    expect(maxConcurrency(readJsonLines(stubLog))).toBe(1);
  });

  it('runs two different providers at once under the default global limit of 2', async () => {
    await runCouncil(councilEnv());
    expect(maxConcurrency(readJsonLines(stubLog))).toBe(2);
  });

  it('dispatches codex read-only, never with the sandbox bypass flag', async () => {
    await runCouncil(councilEnv());
    const codexStarts = readJsonLines(stubLog).filter((event) => event.bin === 'codex' && event.ev === 'start');
    expect(codexStarts.length).toBeGreaterThan(0);
    for (const event of codexStarts) {
      const argv = event.argv as string[];
      expect(argv).toContain('read-only');
      expect(argv).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    }
  });

  it('dispatches gemini and claude read-only too', async () => {
    await runCouncil(councilEnv());
    const starts = readJsonLines(stubLog).filter((event) => event.ev === 'start');
    const gemini = starts.filter((event) => event.bin === 'gemini');
    const claude = starts.filter((event) => event.bin === 'claude');
    expect(gemini.length).toBeGreaterThan(0);
    expect(claude.length).toBeGreaterThan(0);
    for (const event of gemini) {
      const argv = event.argv as string[];
      expect(argv).toEqual(expect.arrayContaining(['--approval-mode', 'plan']));
      expect(argv).not.toContain('--yolo');
    }
    for (const event of claude) {
      expect(event.argv as string[]).toEqual(expect.arrayContaining(['--permission-mode', 'plan']));
    }
  });

  it('records one usage line per dispatch across advice, critique, revision and chair', async () => {
    const { runDir } = await runCouncil(councilEnv());
    const usage = readJsonLines(join(runDir, 'usage.jsonl'));
    // Three seats: 3 advice + 3 critique + 3 revision + 1 chair.
    expect(usage).toHaveLength(10);
    expect(usage.map((line) => line.phase)).toContain('chair');
  });

  it('starts claude with --output-format json, and gemini and codex without it', async () => {
    await runCouncil(councilEnv());
    const starts = readJsonLines(stubLog).filter((event) => event.ev === 'start');
    const claude = starts.filter((event) => event.bin === 'claude');
    expect(claude.length).toBeGreaterThan(0);
    for (const event of claude) expect((event.argv as string[]).slice(0, 2)).toEqual(['--output-format', 'json']);
    for (const event of starts.filter((event) => event.bin !== 'claude')) {
      expect(event.argv as string[]).not.toContain('--output-format');
    }
  });

  it('writes cost_usd on every claude line and on no other line, and keeps the other fields', async () => {
    const { runDir } = await runCouncil(councilEnv());
    const usage = readJsonLines(join(runDir, 'usage.jsonl'));
    const claudeLines = usage.filter((line) => line.provider === 'claude');
    expect(claudeLines.length).toBeGreaterThan(0);
    for (const line of claudeLines) {
      expect(line.cost_usd).toBe(0.25);
      expect(Object.keys(line).sort()).toEqual(['bytes_in', 'bytes_out', 'cost_usd', 'ms', 'ok', 'phase', 'provider', 'seat']);
    }
    for (const line of usage.filter((item) => item.provider !== 'claude')) {
      expect(line).not.toHaveProperty('cost_usd');
      expect(Object.keys(line).sort()).toEqual(['bytes_in', 'bytes_out', 'ms', 'ok', 'phase', 'provider', 'seat']);
    }
  });

  it('passes the claude answer on as text, not as its JSON result', async () => {
    await runCouncil(councilEnv());
    const critiques = promptsOf().filter((prompt) => prompt.includes('Phase: critique'));
    expect(critiques.length).toBeGreaterThan(0);
    expect(critiques.some((prompt) => prompt.includes('Seat C:\nAdvice from the stub. See `src/service.ts:1` for the entry point.\nVERDICT: APPROVE'))).toBe(true);
    expect(critiques.some((prompt) => prompt.includes('"type":"result"'))).toBe(false);
  });

  it('writes the cost of a claude call that fails, and marks that call failed', async () => {
    const { runDir } = await runCouncil(councilEnv({ COUNCIL_STUB_JSON_ERROR: '1' }));
    const claudeLines = readJsonLines(join(runDir, 'usage.jsonl')).filter((line) => line.provider === 'claude');
    expect(claudeLines.length).toBeGreaterThan(0);
    for (const line of claudeLines) {
      expect(line.ok).toBe(false);
      expect(line.cost_usd).toBe(0.25);
    }
  });

  it('writes a cost on every line of a claude-only round, so its total is a number', async () => {
    const { runDir } = await runCouncil(councilEnv({ OMC_COUNCIL_ROSTER: 'claude,claude,claude' }));
    const usage = readJsonLines(join(runDir, 'usage.jsonl'));
    expect(usage).toHaveLength(10);
    expect(usage.every((line) => typeof line.cost_usd === 'number')).toBe(true);
    expect(usage.reduce((sum, line) => sum + (line.cost_usd as number), 0)).toBeCloseTo(2.5, 10);
  });

  it('records the chair synthesis in summary.json and in the run directory', async () => {
    const { runDir, summary } = await runCouncil(councilEnv());
    expect(summary?.chair.seat).toBe('A');
    expect(summary?.chair.status).toBe('valid-unverified');
    expect(readFileSync(join(runDir, 'chair.txt'), 'utf8')).toContain('Chair synthesis');
  });

  it('warns about an artifact path without a context file and still starts', async () => {
    const start = await startCouncilRun({
      cwd: wd,
      env: councilEnv(),
      task: 'review ./src/service.ts',
      contextFiles: [],
      argv: [],
    });
    expect(start.exitCode).toBe(0);
    expect(start.message).toMatch(/--context-file/);
    await waitCouncilRun({ runDir: start.runDir as string, timeoutSec: 60, pollMs: 100 });
  });

  it('refuses an artifact path without a context file when OMC_COUNCIL_REQUIRE_CONTEXT=1', async () => {
    const start = await startCouncilRun({
      cwd: wd,
      env: councilEnv({ OMC_COUNCIL_REQUIRE_CONTEXT: '1' }),
      task: 'review ./src/service.ts',
      contextFiles: [],
      argv: [],
    });
    expect(start.exitCode).toBe(2);
    expect(start.runDir).toBeUndefined();
  });

  it('refuses a round with fewer than two seats before any seat is dispatched', async () => {
    const start = await startCouncilRun({
      cwd: wd,
      env: councilEnv({ OMC_COUNCIL_ROSTER: 'claude' }),
      task: 'review it',
      contextFiles: [],
      argv: [],
    });
    expect(start.exitCode).toBe(2);
    expect(start.message).toContain('at least 2 seats');
    expect(start.runDir).toBeUndefined();
  });

  it('reports a missing run and a dead worker as errors, not as running', async () => {
    const missing = join(wd, 'no-such-run');
    expect(councilRunStatus(missing)).toMatchObject({ state: 'error' });
    expect((await waitCouncilRun({ runDir: missing, timeoutSec: 2, pollMs: 200 })).exitCode).toBe(1);
    const dead = join(wd, 'dead-round');
    mkdirSync(dead, { recursive: true });
    writeFileSync(join(dead, 'request.json'), '{}\n', 'utf8');
    const exited = spawnSync(process.execPath, ['-e', '0']);
    writeFileSync(join(dead, 'worker.pid'), `${exited.pid}\n`, 'utf8');
    expect(councilRunStatus(dead)).toMatchObject({ state: 'error' });
    expect((await waitCouncilRun({ runDir: dead, timeoutSec: 2, pollMs: 200 })).exitCode).toBe(1);
  });

  it('applies a per-provider limit from OMC_COUNCIL_MAX_PARALLEL_CODEX', async () => {
    await runCouncil(councilEnv({ OMC_COUNCIL_ROSTER: 'codex,codex,codex', OMC_COUNCIL_MAX_PARALLEL_CODEX: '2' }));
    expect(maxConcurrency(readJsonLines(stubLog))).toBe(2);
  });

  it('makes one chair attempt when OMC_COUNCIL_CHAIR_FALLBACK_MAX is 0', async () => {
    const { summary } = await runCouncil(councilEnv({ COUNCIL_STUB_CHAIR_FAIL: '1', OMC_COUNCIL_CHAIR_FALLBACK_MAX: '0' }));
    expect(summary?.chair).toMatchObject({ seat: null, status: 'failed', attempts: 1 });
  });

  it('reads every OMC_COUNCIL_* limit and grounding switch into the round request', async () => {
    const start = await startCouncilRun({
      cwd: wd,
      env: councilEnv({
        OMC_COUNCIL_MAX_PARALLEL: '3',
        OMC_COUNCIL_MAX_PARALLEL_GEMINI: '4',
        OMC_COUNCIL_MAX_PARALLEL_CLAUDE: '5',
        OMC_COUNCIL_CHAIR_FALLBACK_MAX: '0',
        OMC_COUNCIL_QUOTE_VERIFY: '0',
        OMC_COUNCIL_REQUIRE_GROUNDED_APPROVE: '1',
        OMC_COUNCIL_DIFF_BASE: 'main',
      }),
      task: 'review it',
      contextFiles: [],
      argv: ['council', 'run'],
    });
    expect(start.exitCode).toBe(0);
    const runDir = start.runDir as string;
    const request = JSON.parse(readFileSync(join(runDir, 'request.json'), 'utf8')) as Record<string, any>;
    expect(request.limits).toEqual({ max: 3, providerDefault: 1, providerMax: { codex: 1, gemini: 4, claude: 5 } });
    expect(request.chairFallbackMax).toBe(0);
    expect(request.grounding).toEqual({ quoteVerify: false, requireGroundedApprove: true, diffBase: 'main' });
    await waitCouncilRun({ runDir, timeoutSec: 60, pollMs: 100 });
  }, 30_000);

  it('wires run, wait and status into the CLI and passes --context-file into the round', async () => {
    const saved = {
      PATH: process.env.PATH,
      OMC_COUNCIL: process.env.OMC_COUNCIL,
      OMC_COUNCIL_ROSTER: process.env.OMC_COUNCIL_ROSTER,
      COUNCIL_STUB_LOG: process.env.COUNCIL_STUB_LOG,
    };
    Object.assign(process.env, {
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
      OMC_COUNCIL: '1',
      OMC_COUNCIL_ROSTER: 'codex,gemini,claude',
      COUNCIL_STUB_LOG: stubLog,
    });
    const lines: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((line?: unknown) => {
      lines.push(String(line));
    });
    // A fresh program per call: commander keeps option values between parses of the same program.
    const cli = (...args: string[]) => {
      const program = new Command();
      program.addCommand(councilCommand());
      return program.parseAsync(['node', 'omc', ...args]);
    };
    try {
      await cli('council', 'run', 'review it', '--context-file', join(wd, 'src', 'service.ts'));
      const runDir = lines[0];
      const request = JSON.parse(readFileSync(join(runDir, 'request.json'), 'utf8')) as { contextFiles: string[] };
      expect(request.contextFiles).toEqual([join(wd, 'src', 'service.ts')]);
      await cli('council', 'wait', '--run-dir', runDir, '--timeout', '60');
      expect(process.exitCode ?? 0).toBe(0);
      await cli('council', 'status', '--run-dir', runDir);
      expect(JSON.parse(lines[lines.length - 1])).toMatchObject({ state: 'done' });
    } finally {
      logSpy.mockRestore();
      process.exitCode = undefined;
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }, 30_000);

  it('returns exit code 2 when wait times out on a run without a summary', async () => {
    const runDir = join(wd, 'running-round');
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, 'request.json'), '{}\n', 'utf8');
    const waited = await waitCouncilRun({ runDir, timeoutSec: 2, pollMs: 200 });
    expect(waited.exitCode).toBe(2);
    expect((await councilRunStatus(runDir)).state).toBe('running');
  });

  it('reports a finished run through status', async () => {
    const { runDir, summary } = await runCouncil(councilEnv());
    expect(await councilRunStatus(runDir)).toEqual({ state: 'done', status: summary?.status });
  });

  it('refuses external seats when disableExternalLLM is set', async () => {
    process.env.OMC_SECURITY = 'strict';
    clearSecurityConfigCache();
    const start = await startCouncilRun({
      cwd: wd,
      env: councilEnv({ OMC_COUNCIL_ROSTER: 'codex,gemini' }),
      task: 'review it',
      contextFiles: [],
      argv: [],
    });
    expect(start.exitCode).toBe(1);
    expect(start.message).toContain('disableExternalLLM');
  });
});

describe('council seat dispatch on Windows', () => {
  it('starts the provider through cmd.exe with a fixed command line and sends the prompt over stdin', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-council-cmd-'));
    const comSpec = join(dir, 'cmd');
    writeFileSync(comSpec, '#!/bin/sh\necho "$@"\ncat\n', 'utf8');
    chmodSync(comSpec, 0o755);
    const runnerUrl = new URL('../../scripts/lib/council/runner.mjs', import.meta.url).href;
    const { dispatch } = await import(runnerUrl);
    const platform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
    vi.stubEnv('COMSPEC', comSpec);
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      // A short one-line prompt: on POSIX claude would take it as an argument.
      const result = await dispatch({ provider: 'claude', prompt: 'a & b', cwd: dir, env: process.env });
      expect(result.stdout).toBe('/d /s /c claude --output-format json -p --permission-mode plan --no-session-persistence --tools Read,Grep,Glob\na & b');
    } finally {
      Object.defineProperty(process, 'platform', platform);
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
