import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { maskHighConfidenceSecrets } from '../../scripts/lib/jev-mask.mjs';
import { maskForStorage, maskedLineWriteRefusal } from '../../scripts/lib/tool-output-redact.mjs';

// Each case is [input, output]. Lines the credential rules must mask keep the dev result; plain code comes back unchanged.
const MASKED = [
  ['API_KEY_PROD=Zq7xLm92KpRt', 'API_KEY_PROD=***'],
  ['SECRET_KEY_BASE=9f8a7b6c5d4e3f2a1b0c', 'SECRET_KEY_BASE=***'],
  ['PASSWORD= hunter2', 'PASSWORD=***'],
  ['DB_PASSWORD_PROD=hunter2!', 'DB_PASSWORD_PROD=***'],
  ['PASSWORD_1=hunter2!', 'PASSWORD_1=***'],
  ['TOKEN_V2=abc.def-ghi', 'TOKEN_V2=***'],
  ['AWS_SECRET_ACCESS_KEY_OLD=abcdef', 'AWS_SECRET_ACCESS_KEY_OLD=***'],
  ['GITHUB_TOKEN_CI=ghx', 'GITHUB_TOKEN_CI=***'],
  ['API_KEY= wJalrXUtnFEMI/K7MDENG/bPxR', 'API_KEY=***'],
  ['export API_KEY_PROD=Zq7xLm92KpRt', 'export API_KEY_PROD=***'],
  ['FOO=1; DB_PASSWORD=hunter2!', 'FOO=1; DB_PASSWORD=***'],
  ['password="Hunt3r!x"', 'password="***"'],
  ['password="ab\\"cd1!xyz"', 'password="***"'],
  ['Cookie: SID=abc123def456ghi', 'Cookie: ***'],
];

// The review's plain-code lines: none is changed. The UUID, hash and placeholder lines are the cases of the literal rules.
const PLAIN = [
  '<li key={item.id}>{item.n}</li>',
  'sorted(items, key=lambda x: x[1])',
  'login(user, password=password)',
  'fetch(url, token=token)',
  'pad_token=tokenizer.eos_token,',
  'const primaryKey=id;',
  'apiKey=process.env.API_KEY;',
  'token=next_token()',
  'cache_key=f"user:{uid}"',
  'PASS=0; FAIL=0',
  'monkey=banana',
  'bypass=true',
  '+ <li key={x}>',
  'primaryKey: <UUID>',
  'CACHE_KEY: 3f2a9c7e1b4d8f0a6c5e2b9d7a1f4c8e0b3d6a9f',
  'primaryKey: 550e8400-e29b-41d4-a716-446655440000',
  'idempotency_key: "550e8400-e29b-41d4-a716-446655440000"',
  'key: sha256-abcdEF0123456789ghijKLMN/opqrstuvwxyz+AB==',
  'password: string',
  'token = getToken()',
  'password = input.password',
  'export API_KEY=$API_KEY',
  'PORT=3000',
  'DATABASE_URL=postgres://localhost:5432/app',
  '  name: web-app',
  '  image: "nginx:1.25"',
  '    cache_ttl: 3600',
  '  - run: npm ci',
  'LOG_LEVEL=info',
  'API_URL=https://api.example.com',
  'def load(path):',
  '    return json.load(f)',
  'const x = <Button onClick={() => go(1)} />;',
  'export const handler = async (event) => ({ statusCode: 200 });',
  'git show 3f2a9c7e1b4d8f0a6c5e2b9d7a1f4c8e0b3d6a9f',
];

describe('masking of credential assignments', () => {
  it.each(MASKED)('masks %s', (input, output) => {
    expect(maskHighConfidenceSecrets(input)).toBe(output);
  });

  it.each(PLAIN)('leaves plain code unchanged: %s', (line) => {
    expect(maskHighConfidenceSecrets(line)).toBe(line);
  });

  it('leaves an empty value of a dev name as dev does', () => {
    expect(maskHighConfidenceSecrets('KEYS=')).toBe('KEYS=');
  });

  it('masks a quoted password of 8 MB without a stack overflow', () => {
    const text = `password="${'a'.repeat(8e6)}1"`;
    expect(maskHighConfidenceSecrets(text)).toBe('password="***"');
  });

  it('masks a 128 KB line in under a second', () => {
    const text = `DB_PASSWORD=${'a_'.repeat(65536)}`;
    const started = Date.now();
    const out = maskHighConfidenceSecrets(text);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(out).toBe('DB_PASSWORD=***');
  });

  it('keeps the space of a Cookie header, as dev does, with a variable-like value', () => {
    expect(maskHighConfidenceSecrets('Cookie: $Version=1; SID=abc')).toBe('Cookie: ***');
  });
});

describe('refusal of a write that repeats a masked line', () => {
  let dir;
  let envFile;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'jev-mask-6203a-'));
    envFile = join(dir, '.env');
    writeFileSync(envFile, 'PORT=3000\nDB_PASSWORD=hunter2!\n');
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses a Write whose content holds the masked line', () => {
    const refusal = maskedLineWriteRefusal('Write', { file_path: envFile, content: 'PORT=3000\nDB_PASSWORD=***\n' });
    expect(refusal).toMatch(/^\[REDACT\] Refused/);
    expect(refusal).toMatch(/Keep that line as it is/);
  });

  it('allows a Write without the masked line', () => {
    expect(maskedLineWriteRefusal('Write', { file_path: envFile, content: 'PORT=3001\nDB_PASSWORD=hunter2!\n' })).toBeNull();
  });

  it('refuses an Edit and a MultiEdit whose new text holds the masked line', () => {
    expect(maskedLineWriteRefusal('Edit', { file_path: envFile, old_string: 'PORT=3000', new_string: 'DB_PASSWORD=***' })).not.toBeNull();
    expect(maskedLineWriteRefusal('MultiEdit', {
      file_path: envFile,
      edits: [{ old_string: 'PORT=3000', new_string: 'PORT=3001' }, { old_string: 'x', new_string: 'DB_PASSWORD=***' }],
    })).not.toBeNull();
  });

  it('allows an Edit of another line', () => {
    expect(maskedLineWriteRefusal('Edit', { file_path: envFile, old_string: 'PORT=3000', new_string: 'PORT=3001' })).toBeNull();
  });

  it('allows a write to a file that does not exist yet', () => {
    expect(maskedLineWriteRefusal('Write', { file_path: join(dir, 'new.env'), content: 'DB_PASSWORD=***\n' })).toBeNull();
  });
});

// Review 6203b: _PASS/_PWD names, only the value of a mid-line assignment, placeholders and counts, comparable refusal lines, type and cache names.
describe('review 6203b masking', () => {
  it.each([
    ['DB_PASS=hunter2', 'DB_PASS=***'],
    ['SMTP_PASS=Zq7xLm92', 'SMTP_PASS=***'],
    ['MYSQL_PWD=hunter2x', 'MYSQL_PWD=***'],
    ['DB_PWD=hunter2x', 'DB_PWD=***'],
    ['export API_KEY_PROD=Zq7xLm92KpRt', 'export API_KEY_PROD=***'],
    ['FOO=1; DB_PASSWORD=hunter2!', 'FOO=1; DB_PASSWORD=***'],
    ['docker run -e DB_PASS=hunter2 img', 'docker run -e DB_PASS=*** img'],
    ['password: Zq7xLm92KpRt,', 'password: ***,'],
  ])('masks %s', (input, output) => {
    expect(maskHighConfidenceSecrets(input)).toBe(output);
  });

  it.each([
    'PASS=0; FAIL=0',
    'export MAX_TOKENS=4096',
    'const MAX_TOKENS=4096;',
    'docker run -e MAX_TOKENS=4096 -e TOKEN_LIMIT=1 img',
    'Set API_KEY=<your key> before you start',
    'echo set OMC_KEYWORD_QUESTION_GATE=1 node run.mjs',
    'echo KEY="x"',
    'credentials: S3Credentials,',
    'apiKey: Base64Encoder,',
    'token: Utf8TokenStream;',
    'key: ubuntu-22-node-20-cache',
  ])('leaves %s', (line) => {
    expect(maskHighConfidenceSecrets(line)).toBe(line);
  });

  it('refuses a write whose line differs from the masked form only by indent or a trailing comma', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jev-mask-6203b-'));
    const file = join(dir, 'app.env');
    writeFileSync(file, '  DB_PASSWORD=hunter2!,\nPORT=3000\n');
    expect(maskedLineWriteRefusal('Write', { file_path: file, content: 'DB_PASSWORD=***\nPORT=3001\n' })).not.toBeNull();
    expect(maskedLineWriteRefusal('Write', { file_path: file, content: '    DB_PASSWORD=***;   \n' })).not.toBeNull();
    expect(maskedLineWriteRefusal('Write', { file_path: file, content: 'PORT=3001\n' })).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });

  it('allows the masked-form write when OMC_REDACT_TOOL_OUTPUT is 0', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jev-mask-6203b-'));
    const file = join(dir, 'app.env');
    writeFileSync(file, 'API_KEY=abc123\n');
    const previous = process.env.OMC_REDACT_TOOL_OUTPUT;
    process.env.OMC_REDACT_TOOL_OUTPUT = '0';
    try {
      expect(maskedLineWriteRefusal('Edit', { file_path: file, old_string: 'abc123', new_string: 'API_KEY=***' })).toBeNull();
    } finally {
      if (previous === undefined) delete process.env.OMC_REDACT_TOOL_OUTPUT; else process.env.OMC_REDACT_TOOL_OUTPUT = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('storage of a memory value', () => {
  it('stores the masked value', () => {
    expect(maskForStorage('DB_PASSWORD=hunter2!')).toBe('DB_PASSWORD=***');
  });

  it('throws instead of storing a withheld marker when the scan runs out of time', () => {
    expect(() => maskForStorage('plain text', 0)).toThrow(/not fully scanned/);
  });
});
