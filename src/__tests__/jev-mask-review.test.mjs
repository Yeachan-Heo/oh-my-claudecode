/* global process */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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

// The write refusal compares lines after trimming and without a trailing comma or semicolon. The masked form (`***`) is checked only
// with OMC_REDACT_TOOL_OUTPUT=1, so the switch is set to 1 for these tests and restored after them.
// A new line that starts with the masked form of a file line (`DB_PASSWORD=*** # db`) is refused too.
describe('refusal of a write that repeats a masked line', () => {
  let dir;
  let envFile;
  let savedSwitch;
  beforeAll(() => {
    savedSwitch = process.env.OMC_REDACT_TOOL_OUTPUT;
    process.env.OMC_REDACT_TOOL_OUTPUT = '1';
    dir = mkdtempSync(join(tmpdir(), 'jev-mask-review-'));
    envFile = join(dir, '.env');
    writeFileSync(envFile, 'PORT=3000\nDB_PASSWORD=hunter2!\n');
  });
  afterAll(() => {
    if (savedSwitch === undefined) delete process.env.OMC_REDACT_TOOL_OUTPUT; else process.env.OMC_REDACT_TOOL_OUTPUT = savedSwitch;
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

// The write refusal with the stored secret literals: a stored value shows as [REDACTED] in the hooks' output. The switch is set to 1 for
// these tests and restored after each one, so they hold whatever the default is.
describe('refusal of a write that puts [REDACTED] or a masked assignment in place of a real value', () => {
  const STORE = { literals: ['stored-test-value-7'], notice: '' };
  const UNREADABLE = { literals: [], notice: 'the secret store cannot be read' };
  let dir;
  let previous;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'jev-mask-store-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => {
    previous = process.env.OMC_REDACT_TOOL_OUTPUT;
    process.env.OMC_REDACT_TOOL_OUTPUT = '1';
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.OMC_REDACT_TOOL_OUTPUT; else process.env.OMC_REDACT_TOOL_OUTPUT = previous;
  });
  const fileWith = (name, content) => {
    const file = join(dir, name);
    writeFileSync(file, content);
    return file;
  };

  it('refuses a Write, Edit and MultiEdit that write a stored value back as [REDACTED] in an assignment', () => {
    const file = fileWith('assign.env', 'SERVICE_NAME=stored-test-value-7\nPORT=3000\n');
    expect(maskedLineWriteRefusal('Write', { file_path: file, content: 'SERVICE_NAME=[REDACTED]\nPORT=3000\n' }, STORE))
      .toMatch(/^\[REDACT\] Refused: the new text repeats the line "SERVICE_NAME=\[REDACTED\]"/);
    expect(maskedLineWriteRefusal('Edit', { file_path: file, old_string: 'PORT=3000', new_string: 'SERVICE_NAME=[REDACTED]' }, STORE)).not.toBeNull();
    expect(maskedLineWriteRefusal('Edit', { file_path: file, old_string: 'stored-test-value-7', new_string: '[REDACTED]' }, STORE)).not.toBeNull();
    expect(maskedLineWriteRefusal('MultiEdit', {
      file_path: file,
      edits: [{ old_string: 'PORT=3000', new_string: 'PORT=3001' }, { old_string: 'SERVICE_NAME=stored-test-value-7', new_string: 'SERVICE_NAME=[REDACTED]' }],
    }, STORE)).not.toBeNull();
  });

  it('refuses a key: value line that writes a stored value back as [REDACTED]', () => {
    const file = fileWith('keyvalue.yml', 'note: stored-test-value-7\n');
    expect(maskedLineWriteRefusal('Write', { file_path: file, content: 'note: [REDACTED]\n' }, STORE)).not.toBeNull();
    expect(maskedLineWriteRefusal('Edit', { file_path: file, old_string: 'stored-test-value-7', new_string: '[REDACTED]' }, STORE)).not.toBeNull();
  });

  it('refuses the masked form of a line whose value is both a stored value and a credential pattern', () => {
    const file = fileWith('both.env', 'API_KEY=stored-test-value-7\nPORT=3000\n');
    expect(maskedLineWriteRefusal('Write', { file_path: file, content: 'API_KEY=***\nPORT=3000\n' }, STORE)).not.toBeNull();
  });

  it('refuses an Edit that writes a masked value in place of the real value on its line', () => {
    const file = fileWith('value-edit.env', 'API_KEY=realvalue1\nPORT=3000\n');
    expect(maskedLineWriteRefusal('Edit', { file_path: file, old_string: 'realvalue1', new_string: '***' }, STORE)).not.toBeNull();
  });

  it('allows a write that keeps the real line of a stored value', () => {
    const file = fileWith('keep.env', 'API_KEY=stored-test-value-7\nPORT=3000\n');
    expect(maskedLineWriteRefusal('Write', { file_path: file, content: 'API_KEY=stored-test-value-7\nPORT=3001\n' }, STORE)).toBeNull();
  });

  it('allows a file that already holds a [REDACTED] line when it is written unchanged', () => {
    const file = fileWith('held.env', 'SERVICE_NAME=[REDACTED]\nPORT=3000\n');
    expect(maskedLineWriteRefusal('Write', { file_path: file, content: 'SERVICE_NAME=[REDACTED]\nPORT=3000\n' }, STORE)).toBeNull();
  });

  it('refuses a new [REDACTED] line when the secret store cannot be read, and says so', () => {
    const file = fileWith('unread.env', 'PORT=3000\n');
    expect(maskedLineWriteRefusal('Write', { file_path: file, content: 'PORT=3000\nSERVICE_NAME=[REDACTED]\n' }, UNREADABLE)).toMatch(/could not be read/);
  });

  it('lets other text pass when the secret store cannot be read', () => {
    const file = fileWith('other.env', 'PORT=3000\nNOTE=[REDACTED]\n');
    expect(maskedLineWriteRefusal('Write', { file_path: file, content: 'PORT=3001\nNOTE=[REDACTED]\n' }, UNREADABLE)).toBeNull();
    expect(maskedLineWriteRefusal('Edit', { file_path: file, old_string: 'PORT=3000', new_string: 'PORT=3001' }, UNREADABLE)).toBeNull();
  });

  it('allows a write to a file that does not exist yet when the secret store cannot be read', () => {
    expect(maskedLineWriteRefusal('Write', { file_path: join(dir, 'absent.env'), content: 'SERVICE_NAME=[REDACTED]\n' }, UNREADABLE)).toBeNull();
  });

  it('refuses a Write of only API_KEY=*** over a file that holds both the masked and the real line', () => {
    const file = fileWith('two-lines.env', 'API_KEY=***\nAPI_KEY=realvalue1\n');
    expect(maskedLineWriteRefusal('Write', { file_path: file, content: 'API_KEY=***\n' }, STORE)).toMatch(/^\[REDACT\] Refused: the new text writes API_KEY=\*\*\*/);
  });

  it('allows a Write that keeps both the real line and the masked line', () => {
    const file = fileWith('keep-both.env', 'API_KEY=***\nAPI_KEY=realvalue1\n');
    expect(maskedLineWriteRefusal('Write', { file_path: file, content: 'API_KEY=***\nAPI_KEY=realvalue1\n' }, STORE)).toBeNull();
  });

  it('allows an Edit that removes only the real line', () => {
    const file = fileWith('drop-real.env', 'API_KEY=***\nAPI_KEY=realvalue1\n');
    expect(maskedLineWriteRefusal('Edit', { file_path: file, old_string: 'API_KEY=realvalue1\n', new_string: '' }, STORE)).toBeNull();
  });

  it('refuses a Write of API_KEY=[REDACTED] over a stored value when OMC_REDACT_TOOL_OUTPUT is 0', () => {
    process.env.OMC_REDACT_TOOL_OUTPUT = '0';
    const file = fileWith('off-assign.env', 'API_KEY=stored-test-value-7\nPORT=3000\n');
    expect(maskedLineWriteRefusal('Write', { file_path: file, content: 'API_KEY=[REDACTED]\nPORT=3000\n' }, STORE))
      .toMatch(/^\[REDACT\] Refused: the new text repeats the line "API_KEY=\[REDACTED\]"/);
  });

  it('refuses a new [REDACTED] line when the secret store cannot be read and OMC_REDACT_TOOL_OUTPUT is 0', () => {
    process.env.OMC_REDACT_TOOL_OUTPUT = '0';
    const file = fileWith('off-unread.env', 'PORT=3000\n');
    expect(maskedLineWriteRefusal('Write', { file_path: file, content: 'PORT=3000\nSERVICE_NAME=[REDACTED]\n' }, UNREADABLE)).toMatch(/could not be read/);
  });

  it('lets a Write of API_KEY=*** over a pattern value pass when OMC_REDACT_TOOL_OUTPUT is 0, and refuses it when the switch is 1', () => {
    const file = fileWith('off-pattern.env', 'API_KEY=abc123\n');
    process.env.OMC_REDACT_TOOL_OUTPUT = '0';
    expect(maskedLineWriteRefusal('Write', { file_path: file, content: 'API_KEY=***\n' }, STORE)).toBeNull();
    process.env.OMC_REDACT_TOOL_OUTPUT = '1';
    expect(maskedLineWriteRefusal('Write', { file_path: file, content: 'API_KEY=***\n' }, STORE)).not.toBeNull();
  });

  it('keeps refusing the stored values and lets the credential-pattern write pass when OMC_REDACT_TOOL_OUTPUT is 0', () => {
    process.env.OMC_REDACT_TOOL_OUTPUT = '0';
    const stored = fileWith('off-stored.env', 'SERVICE_NAME=stored-test-value-7\n');
    const both = fileWith('off-both.env', 'API_KEY=***\nAPI_KEY=realvalue1\n');
    expect(maskedLineWriteRefusal('Write', { file_path: stored, content: 'SERVICE_NAME=[REDACTED]\n' }, STORE)).toMatch(/^\[REDACT\] Refused: the new text repeats the line "SERVICE_NAME=\[REDACTED\]"/);
    expect(maskedLineWriteRefusal('Write', { file_path: stored, content: 'SERVICE_NAME=[REDACTED]\n' }, UNREADABLE)).toMatch(/could not be read/);
    expect(maskedLineWriteRefusal('Write', { file_path: both, content: 'API_KEY=***\n' }, STORE)).toBeNull();
  });
});

describe('storage of a memory value', () => {
  let previous;
  beforeEach(() => {
    previous = process.env.OMC_REDACT_TOOL_OUTPUT;
    process.env.OMC_REDACT_TOOL_OUTPUT = '1';
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.OMC_REDACT_TOOL_OUTPUT; else process.env.OMC_REDACT_TOOL_OUTPUT = previous;
  });

  it('stores the masked value', () => {
    expect(maskForStorage('DB_PASSWORD=hunter2!')).toBe('DB_PASSWORD=***');
  });

  it('throws instead of storing a withheld marker when the scan runs out of time', () => {
    expect(() => maskForStorage('plain text', 0)).toThrow(/not fully scanned/);
  });

  it.each([['unset', undefined], ['0', '0']])('returns the value unchanged when the switch is %s', (_name, value) => {
    if (value === undefined) delete process.env.OMC_REDACT_TOOL_OUTPUT;
    else process.env.OMC_REDACT_TOOL_OUTPUT = value;
    expect(maskForStorage('DB_PASSWORD=hunter2!')).toBe('DB_PASSWORD=hunter2!');
  });
});
