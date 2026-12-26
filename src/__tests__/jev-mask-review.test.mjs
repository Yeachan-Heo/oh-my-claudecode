/* global process */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { maskHighConfidenceSecrets } from '../../scripts/lib/jev-mask.mjs';
import { maskForStorage, maskedLineWriteRefusal } from '../../scripts/lib/tool-output-redact.mjs';

// One table for the review rounds 6203a to 6203d. [input, expected output]: a value of the uppercase assignment rule is masked as `***`,
// anything else is the input unchanged. The rule covers a name in capitals that holds KEY, TOKEN, SECRET, PASSWORD, PASSWD or CREDENTIAL,
// or ends in _PASS or _PWD; lowercase and colon forms are not masked by it (the dev rules are the only rules for them).

// Credential assignments: the dev rules (the names of the line start) and the uppercase assignment after a line start, a space or a `;`.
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
  ['Cookie: SID=abc123def456ghi', 'Cookie: ***'],
  ['DB_PASS=hunter2', 'DB_PASS=***'],
  ['SMTP_PASS=Zq7xLm92', 'SMTP_PASS=***'],
  ['MYSQL_PWD=hunter2x', 'MYSQL_PWD=***'],
  ['DB_PWD=hunter2x', 'DB_PWD=***'],
  ['docker run -e DB_PASS=hunter2 img', 'docker run -e DB_PASS=*** img'],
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
  ['echo KEY="x"', 'echo KEY="***"'],
  ['echo KEY=VALUE output', 'echo KEY=*** output'],
  ['export API_KEY=12345', 'export API_KEY=***'],
  ['export DB_PASSWORD=abc;', 'export DB_PASSWORD=***;'],
  ['export OMC_SERVE_TOKEN=...', 'export OMC_SERVE_TOKEN=***'],
  ['it prints OMC_SECRETS_HELPER=1. Only', 'it prints OMC_SECRETS_HELPER=*** Only'],
  ['export DB_PASSWORD={config.pw}', 'export DB_PASSWORD=***}'],
  ['export DB_PASSWORD=process.env.DB_PASSWORD', 'export DB_PASSWORD=***'],
  ['export API_KEY=`cat key`', 'export API_KEY=*** key`'],
  ['export DB_PASSWORD=${A}Zq7xLm92', 'export DB_PASSWORD=***'],
  ['export DB_PASSWORD=<x>Zq7xLm92', 'export DB_PASSWORD=***'],
  ['echo x;DB_PASSWORD=Zq7xLm92', 'echo x;DB_PASSWORD=***'],
  ['echo DB_PASSWORD=abc}', 'echo DB_PASSWORD=***}'],
  ['echo API_KEY=abc,', 'echo API_KEY=***,'],
  ['echo API_KEY_PROD=live-abc123;', 'echo API_KEY_PROD=***;'],
  ['echo TOKEN="abc)"', 'echo TOKEN="***"'],
  ['echo SECRET=\\"abc\\"', 'echo SECRET=\\"***\\"'],
  ['env X=1 DB_PASSWORD=x y', 'env X=1 DB_PASSWORD=*** y'],
  ['echo CREDENTIALS=uvw', 'echo CREDENTIALS=***'],
  ['echo DB_PASSWORD=trueish', 'echo DB_PASSWORD=***'],
  ['  const proxyUrl = `http://omc:${token}@127.0.0.1:${port}`;', '  const proxyUrl = `http://omc:***@127.0.0.1:${port}`;'],
];

// Lines that stay as they are: plain code, references and placeholders as a whole value, counters with a number, empty values, and the
// lowercase forms that no rule of this table masks.
const KEEP = [
  String.raw`  SESSION_KEY=$(printf '%s\n' "$TRANSCRIPT_PATH" | sed -n 's/.*\([0-9a-fA-F][0-9a-fA-F-]\{35\}\).*/\1/p' | head -1)`,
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
  'PASS=0',
  'monkey=banana',
  'bypass=true',
  'echo DB_PASSWORD=true',
  'export TOKEN=No;',
  'echo API_KEY="OFF"',
  'echo SECRET=0 DB_PASS=1',
  '+ <li key={x}>',
  'git show 3f2a9c7e1b4d8f0a6c5e2b9d7a1f4c8e0b3d6a9f',
  'password = input.password',
  'token = getToken()',
  'name: web-app',
  '  image: "nginx:1.25"',
  '    cache_ttl: 3600',
  '  - run: npm ci',
  'export API_KEY=$API_KEY',
  'export DB_PASSWORD=$DB_PASS',
  'export DB_PASSWORD=${DB_PASS}',
  'export DB_PASSWORD=$(cat x)',
  'export DB_PASSWORD="${DB_PASS}"',
  'export DB_PASSWORD=<your password>',
  'Set API_KEY=<your key> before you start',
  'echo set OMC_KEYWORD_QUESTION_GATE=1 node run.mjs',
  'export MAX_TOKENS=4096',
  'const MAX_TOKENS=4096;',
  'docker run -e MAX_TOKENS=4096 -e TOKEN_LIMIT=1 img',
  'export KEY_COUNT=12',
  'export TOKEN_TTL=3600',
  'export SESSION_TIMEOUT=30000',
  'echo KEYS=',
  'echo DB_PASSWORD=',
  'PORT=3000',
  'DATABASE_URL=postgres://localhost:5432/app',
  'LOG_LEVEL=info',
  'API_URL=https://api.example.com',
  'def load(path):',
  '    return json.load(f)',
  'const x = <Button onClick={() => go(1)} />;',
  'export const handler = async (event) => ({ statusCode: 200 });',
];

describe('masking of credential assignments', () => {
  it.each(MASK)('masks %s', (input, output) => {
    expect(maskHighConfidenceSecrets(input)).toBe(output);
  });

  it.each(KEEP)('leaves %s', (line) => {
    expect(maskHighConfidenceSecrets(line)).toBe(line);
  });

  it('leaves an empty value of a dev name as dev does', () => {
    expect(maskHighConfidenceSecrets('KEYS=')).toBe('KEYS=');
  });

  it('masks a quoted uppercase password of 8 MB without a stack overflow', () => {
    const text = `DB_PASSWORD="${'a'.repeat(8e6)}1"`;
    expect(maskHighConfidenceSecrets(text)).toBe('DB_PASSWORD=***');
  });

  it('masks a 128 KB line in under a second', () => {
    const text = `DB_PASSWORD=${'a_'.repeat(65536)}`;
    const started = Date.now();
    const out = maskHighConfidenceSecrets(text);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(out).toBe('DB_PASSWORD=***');
  });

  it('scans 1 MB of key:; input and KEY= input in under 100 ms', () => {
    const colons = 'key:'.repeat(1e5) + ';'.repeat(1e5);
    const assigns = 'KEY='.repeat(2e5);
    const started = Date.now();
    expect(maskHighConfidenceSecrets(colons)).toBe(colons);
    expect(maskHighConfidenceSecrets(assigns)).toBe('KEY=***');
    expect(Date.now() - started).toBeLessThan(100);
  });

  it('scans 1 MB of ordinary code in under 100 ms', () => {
    const line = 'const x = items.map((item) => <li key={item.id}>{item.n}</li>);\n';
    const text = line.repeat(Math.ceil(1e6 / line.length));
    const started = Date.now();
    expect(maskHighConfidenceSecrets(text)).toBe(text);
    expect(Date.now() - started).toBeLessThan(100);
  });
});

// The write refusal compares lines after trimming and without a trailing comma or semicolon; OMC_REDACT_TOOL_OUTPUT=0 turns it off.
// A new line that starts with the masked form of a file line (`DB_PASSWORD=*** # db`) is refused too.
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

  it('refuses a Write that writes a second masked assignment over a real value', () => {
    const file = join(dir, 'two.env');
    writeFileSync(file, 'API_KEY=***\nAPI_KEY=realvalue1\n');
    expect(maskedLineWriteRefusal('Write', { file_path: file, content: 'API_KEY=***\nAPI_KEY=***\n' })).toMatch(/^\[REDACT\] Refused: the new text writes API_KEY=\*\*\*/);
  });

  it('refuses an Edit whose new text writes a masked assignment with a different tail', () => {
    const file = join(dir, 'export.env');
    writeFileSync(file, '# old: API_KEY=***\nexport API_KEY=realvalue1 && npm test\n');
    expect(maskedLineWriteRefusal('Edit', {
      file_path: file,
      old_string: 'export API_KEY=realvalue1 && npm test',
      new_string: 'export API_KEY=*** && npm run test',
    })).toMatch(/Refused: the new text writes API_KEY=\*\*\*/);
  });

  it('allows a Write of the file as it is, with a masked assignment next to a real value', () => {
    const file = join(dir, 'same.env');
    writeFileSync(file, 'API_KEY=***\nAPI_KEY=realvalue1\n');
    expect(maskedLineWriteRefusal('Write', { file_path: file, content: 'API_KEY=***\nAPI_KEY=realvalue1\n' })).toBeNull();
  });

  it('allows an Edit whose old_string equals its new_string', () => {
    const file = join(dir, 'same-edit.env');
    writeFileSync(file, 'API_KEY=***\nAPI_KEY=realvalue1\n');
    expect(maskedLineWriteRefusal('Edit', { file_path: file, old_string: 'API_KEY=***', new_string: 'API_KEY=***' })).toBeNull();
  });

  it('allows a Write of two names, one with a real value, written as they are', () => {
    const file = join(dir, 'two-names.env');
    writeFileSync(file, 'API_KEY=*** DB_PASSWORD=hunter2!\n');
    expect(maskedLineWriteRefusal('Write', { file_path: file, content: 'API_KEY=*** DB_PASSWORD=hunter2!\n' })).toBeNull();
  });

  it('refuses a masked assignment over a real value below a private key block, without throwing', () => {
    const file = join(dir, 'key.env');
    writeFileSync(file, '-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEAr\n-----END PRIVATE KEY-----\nAPI_KEY=realvalue1\n');
    let refusal;
    expect(() => { refusal = maskedLineWriteRefusal('Write', { file_path: file, content: 'API_KEY=***\n' }); }).not.toThrow();
    expect(refusal).toMatch(/^\[REDACT\] Refused/);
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
