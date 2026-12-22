import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildWebchatPack } from '../pack.js';

const TOKEN = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'webchat-pack-'));
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('buildWebchatPack', () => {
  it('masks a token of a known shape in a listed file and in the instructions', () => {
    writeFileSync(join(root, 'config.ts'), `export const GH = '${TOKEN}';\n`);

    const pack = buildWebchatPack({ root, addFiles: ['config.ts'], readFiles: [], includeMap: false, instructions: `use ${TOKEN}` });

    expect(pack).not.toContain(TOKEN);
    expect(pack).toContain('ghp_[REDACTED]');
  });

  it('lists a tracked name with a non-ASCII letter as it is, not C-quoted', () => {
    mkdirSync(join(root, 'docs'));
    writeFileSync(join(root, 'docs', 'zażółć.md'), 'x\n');
    execFileSync('git', ['add', '--', 'docs/zażółć.md'], { cwd: root, stdio: 'ignore' });

    const pack = buildWebchatPack({ root, addFiles: [], readFiles: [], includeMap: true, instructions: 'look' });

    expect(pack).toContain('docs/zażółć.md');
    expect(pack).not.toContain('\\305');
  });

  it('refuses a listed file larger than the input cap before it is read', () => {
    writeFileSync(join(root, 'big.txt'), 'x'.repeat(500));

    expect(() =>
      buildWebchatPack({
        root,
        addFiles: ['big.txt'],
        readFiles: [],
        includeMap: false,
        instructions: '',
        env: { ...process.env, OMC_PROVIDER_ADVISOR_CAP_INPUT: '100' },
      }),
    ).toThrow(/does not fit/);
  });

  it('masks a literal after password, passwd or secret, an api key value with a digit, and npm tokens, and leaves ordinary code as it is', () => {
    writeFileSync(
      join(root, 'config.ts'),
      [
        'export interface Settings {',
        '  apiKey: string;',
        '}',
        'if (apiKey === undefined) throw new Error("missing");',
        'const cfg = { apiKey: abcd1234efgh5678 };',
        'const password = "S3cretPassw0rd!";',
        "passwd: 'hunter22hunter';",
        'const secret = "s3cr3t-value";',
        'const npm = "npm_abcdefghijklmnopqrstuvwxyz0123456789";',
        '',
      ].join('\n'),
    );
    writeFileSync(join(root, 'registry-sample.txt'), '//registry.npmjs.org/:_authToken=npm_abcdefghijklmnopqrstuvwxyz0123456789\n');

    const pack = buildWebchatPack({ root, addFiles: ['config.ts', 'registry-sample.txt'], readFiles: [], includeMap: false, instructions: '' });

    expect(pack).toContain('  apiKey: string;');
    expect(pack).toContain('if (apiKey === undefined) throw');
    expect(pack).toContain('{ apiKey: [REDACTED] }');
    expect(pack).toContain('password = "[REDACTED]"');
    expect(pack).toContain("passwd: '[REDACTED]'");
    expect(pack).toContain('secret = "[REDACTED]"');
    expect(pack).toContain('_authToken=[REDACTED]');
    for (const secret of ['S3cretPassw0rd!', 'hunter22hunter', 's3cr3t-value', 'abcd1234efgh5678', 'npm_abcdefghijklmnopqrstuvwxyz0123456789']) {
      expect(pack).not.toContain(secret);
    }
  });

  it('masks a JWT and a dotted key after an API key or authorization name, and a password with an apostrophe, and keeps a dotted code reference', () => {
    // The secret values are assembled from pieces, so the test file holds no whole credential.
    const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjMifQ', 'c2ln'].join('.');
    const sendgridKey = ['SG', 'abc123def456', 'ghi789jkl012'].join('.');
    const quotedSecret = ['Pa55', "'", 'w0rd!'].join('');
    writeFileSync(
      join(root, 'config.ts'),
      [
        `const headers = { Authorization: ${jwt} };`,
        `api_key: ${sendgridKey}`,
        `password = "${quotedSecret}";`,
        'const key = { apiKey: config.v2.key };',
        'const env = { apiKey: process.env.S3_ACCESS_KEY, Authorization: this.oauth2Client.token };',
        'const user = { authorization: user.session2.id };',
        '',
      ].join('\n'),
    );

    const pack = buildWebchatPack({ root, addFiles: ['config.ts'], readFiles: [], includeMap: false, instructions: '' });

    expect(pack).toContain('{ Authorization: [REDACTED] }');
    expect(pack).toContain('api_key: [REDACTED]');
    expect(pack).toContain('password = "[REDACTED]";');
    expect(pack).toContain('{ apiKey: config.v2.key }');
    expect(pack).toContain('{ apiKey: process.env.S3_ACCESS_KEY, Authorization: this.oauth2Client.token }');
    expect(pack).toContain('{ authorization: user.session2.id }');
    for (const secret of [jwt, sendgridKey, quotedSecret]) {
      expect(pack).not.toContain(secret);
    }
  });

  it('tells the chat to leave a blank line before every path line, the layout the answer parser requires', () => {
    const pack = buildWebchatPack({ root, addFiles: [], readFiles: [], includeMap: false, instructions: 'look' });

    expect(pack).toContain('Leave a blank line before every path line.');
  });
});
