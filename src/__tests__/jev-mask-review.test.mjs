import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { maskHighConfidenceSecrets } from '../../scripts/lib/jev-mask.mjs';
import { maskForStorage, maskedLineWriteRefusal } from '../../scripts/lib/tool-output-redact.mjs';

// One table for the review rounds 6203a, 6203b and 6203c. [input, expected output]: the value is masked as `***`, anything else is
// the input unchanged. A line the masking keeps unchanged is also a case here (KEEP).

// Rounds 6203a and 6203b: credential names, the dev baseline, and the plain-code lines.
const MASK = [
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
  ['Cookie: $Version=1; SID=abc', 'Cookie: ***'],
  ['DB_PASS=hunter2', 'DB_PASS=***'],
  ['SMTP_PASS=Zq7xLm92', 'SMTP_PASS=***'],
  ['MYSQL_PWD=hunter2x', 'MYSQL_PWD=***'],
  ['DB_PWD=hunter2x', 'DB_PWD=***'],
  ['docker run -e DB_PASS=hunter2 img', 'docker run -e DB_PASS=*** img'],
  ['password: Zq7xLm92KpRt,', 'password: ***,'],
  ['  DB_PASSWORD=hunter2!', '  DB_PASSWORD=***'],
  ['export MAX_TOKENS_X=abc123', 'export MAX_TOKENS_X=***'],
  ['export DB_PASSWORD=p@ss;w0rd!long', 'export DB_PASSWORD=***'],
  ['export DB_PASSWORD=Pa55"w0rdLong', 'export DB_PASSWORD=***'],
  ['"cmd": "export API_KEY=\\"Zq7xLm92KpRtVw3\\""', '"cmd": "export API_KEY=\\"***\\""'],
  ['export DB_PASSWORD=12345678901234', 'export DB_PASSWORD=***'],
  ['  DB_PASSWORD=8412907734', '  DB_PASSWORD=***'],
  ['-e API_SECRET=98765432109', '-e API_SECRET=***'],
  ['DB_PWD=12345678', 'DB_PWD=***'],
  ['export REFRESH_TOKENS=Zq7xLm92KpRtVw3', 'export REFRESH_TOKENS=***'],
  ['export API_TOKENS=a,b', 'export API_TOKENS=***'],
  ['  GITHUB_TOKENS=abcdef', '  GITHUB_TOKENS=***'],
  ['MAX_TOKENS=abc123', 'MAX_TOKENS=***'],
  ['password: Summer2024Store,', 'password: ***,'],
  ['const token = "Zq7xLm92KpRtStore";', 'const token = "***";'],
  ["api_key: \"9f8a7b6c5d4eclient\",", 'api_key: "***",'],
  ['client_secret: AB12-CD34-EF56-GH78', 'client_secret: ***'],
  ['token: Zq7xLm92KpRtVw3-abcd1234', 'token: ***'],
  ['password: Xk9-mP2q-R7vT-4nB8', 'password: ***'],
  ['API_KEY: live-9f8e7d6c5b4a-3210', 'API_KEY: ***'],
  ['export API_KEY=$API_KEY_X1', 'export API_KEY=$API_KEY_X1'],
];

// Lines that stay as they are: plain code, placeholders, counters, references, type names without digits, UUIDs and hashes.
const KEEP = [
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
  'key: ubuntu-22-node-20-cache',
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
  'credentials: Credentials,',
  'export MAX_TOKENS=4096',
  'const MAX_TOKENS=4096;',
  'docker run -e MAX_TOKENS=4096 -e TOKEN_LIMIT=1 img',
  'Set API_KEY=<your key> before you start',
  'echo set OMC_KEYWORD_QUESTION_GATE=1 node run.mjs',
  'export KEY_COUNT=12',
  'export TOKEN_TTL=3600',
  'export SESSION_TIMEOUT=30000',
  'export DB_PASSWORD=$DB_PASS',
  'export DB_PASSWORD=${DB_PASS}',
  'export DB_PASSWORD=process.env.DB_PASSWORD',
  'export DB_PASSWORD={config.pw}',
  'export DB_PASSWORD=<your password>',
  'export API_KEY=`cat key`',
  'export API_KEY=12345',
  'PASS=0',
  'export DB_PASSWORD=abc;',
  'echo KEY=VALUE output',
  'export OMC_SERVE_TOKEN=...',
  'it prints OMC_SECRETS_HELPER=1. Only',
];

describe('masking of credential assignments (rounds 6203a, 6203b, 6203c)', () => {
  it.each(MASK)('masks %s', (input, output) => {
    expect(maskHighConfidenceSecrets(input)).toBe(output);
  });

  it.each(KEEP)('leaves %s', (line) => {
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

  it('scans 1 MB of ordinary code in under 100 ms', () => {
    const line = 'const x = items.map((item) => <li key={item.id}>{item.n}</li>);\n';
    const text = line.repeat(Math.ceil(1e6 / line.length));
    const started = Date.now();
    expect(maskHighConfidenceSecrets(text)).toBe(text);
    expect(Date.now() - started).toBeLessThan(100);
  });
});

// Round 6203b: the write refusal compares lines after trimming and without a trailing comma or semicolon; OMC_REDACT_TOOL_OUTPUT=0 turns it off.
// Round 6203c: a new line that starts with the masked form of a file line (`DB_PASSWORD=*** # db`) is refused too.
describe('refusal of a write that repeats a masked line', () => {
  let dir;
  let envFile;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'jev-mask-review-'));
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

  it('refuses a masked line with a comment after the value', () => {
    expect(maskedLineWriteRefusal('Write', { file_path: envFile, content: 'DB_PASSWORD=*** # db\n' })).not.toBeNull();
  });

  it('allows a Write without the masked line', () => {
    expect(maskedLineWriteRefusal('Write', { file_path: envFile, content: 'PORT=3001\nDB_PASSWORD=hunter2!\n' })).toBeNull();
  });

  it('refuses an indented or comma-terminated masked line', () => {
    expect(maskedLineWriteRefusal('Write', { file_path: envFile, content: '  DB_PASSWORD=***,\n' })).not.toBeNull();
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

  it('allows the masked-form write when OMC_REDACT_TOOL_OUTPUT is 0', () => {
    const file = join(dir, 'app.env');
    writeFileSync(file, 'API_KEY=abc123\n');
    const previous = process.env.OMC_REDACT_TOOL_OUTPUT;
    process.env.OMC_REDACT_TOOL_OUTPUT = '0';
    try {
      expect(maskedLineWriteRefusal('Edit', { file_path: file, old_string: 'abc123', new_string: 'API_KEY=***' })).toBeNull();
    } finally {
      if (previous === undefined) delete process.env.OMC_REDACT_TOOL_OUTPUT; else process.env.OMC_REDACT_TOOL_OUTPUT = previous;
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
