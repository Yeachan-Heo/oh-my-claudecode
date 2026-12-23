import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as jevMask from '../../scripts/lib/jev-mask.mjs';
import { maskSecrets as shellChecksMaskSecrets } from '../../scripts/lib/shell-checks.mjs';
import { maskListText } from '../../scripts/lib/jev-task-list.mjs';
import { cleanForJevLong } from '../../scripts/lib/jev-series-mask.mjs';
import { maskJevState } from '../../scripts/lib/jev-state-mask.mjs';

const { maskSecrets, maskSplitValues } = jevMask;

const VALUE = 'q8Zx3vLm2Pk9Wd4T';
// A 20-character key body (letters and digits) and one that is one character short.
const BODY_20 = 'a1b2c3d4e5f6g7h8i9j0';
const BODY_19 = BODY_20.slice(0, 19);

describe('maskSplitValues: the value of a name on the line before', () => {
  it('masks the value on the next line after a name that ends in its separator', () => {
    expect(maskSplitValues(`API_TOKEN:\n${VALUE}`)).toBe('API_TOKEN:\n***');
  });

  it('reads the value after blank lines', () => {
    expect(maskSplitValues(`password:\n\n${VALUE}`)).toBe('password:\n\n***');
  });

  it('reads the value after a lone backslash at the end of a name line, which is no value', () => {
    expect(maskSplitValues(`API_TOKEN=\\\n${VALUE}`)).toBe('API_TOKEN=\\\n***');
  });

  it('reads the value after a serialized line break (a JSON-escaped text)', () => {
    expect(maskSplitValues(`token:\\n${VALUE}`)).toBe('token:\\n***');
  });

  it('reads a quoted value on the next line', () => {
    expect(maskSplitValues(`secret:\n"${VALUE}"`)).toBe('secret:\n"***"');
  });

  it('reads a value that starts with a table bar', () => {
    expect(maskSplitValues(`TOKEN:\n|${VALUE}`)).toBe('TOKEN:\n|***');
  });

  it('reads a name written in the header style (an upper-case key with a dash before it)', () => {
    expect(maskSplitValues(`X-Api-Key:\n${VALUE}`)).toBe('X-Api-Key:\n***');
  });

  it('reads a name line that closes with a quote (a name in a trace line)', () => {
    expect(maskSplitValues(`echo "API_TOKEN:"\n${VALUE}`)).toBe('echo "API_TOKEN:"\n***');
  });

  it('does not read a name line whose quote is followed by text on the line', () => {
    const text = `"TOKEN:"abc\n${VALUE}`;
    expect(maskSplitValues(text)).toBe(text);
  });

  it('leaves a markdown heading after the name line unchanged', () => {
    expect(maskSplitValues('TOKEN:\n## Setup 2\nmore')).toBe('TOKEN:\n## Setup 2\nmore');
  });

  it('leaves a header field of its own after the name line unchanged', () => {
    expect(maskSplitValues('API_KEY:\nContent-Type: application/json')).toBe('API_KEY:\nContent-Type: application/json');
  });

  it('leaves a PEM delimiter after the name line unchanged, so the key block is still read as a block', () => {
    const text = 'token:\n-----BEGIN PRIVATE KEY-----';
    expect(maskSplitValues(text)).toBe(text);
  });

  it('does not read a value after a name with a value on its own line', () => {
    const text = `API_TOKEN: abc\n${VALUE}`;
    expect(maskSplitValues(text)).toBe(text);
  });

  it('does not read a value after a line without a separator', () => {
    const text = `API_TOKEN\n${VALUE}`;
    expect(maskSplitValues(text)).toBe(text);
  });

  it('does not read a value after a line without a secret name', () => {
    const text = `hello\n${VALUE}`;
    expect(maskSplitValues(text)).toBe(text);
  });
});

describe('maskSecrets: a value on the line after its name', () => {
  it('masks the value after a serialized line break and a quote', () => {
    expect(maskSecrets(`credentials:\\n"${VALUE}"`)).not.toContain(VALUE);
  });

  it('masks the value on a line that starts with a table bar', () => {
    expect(maskSecrets(`TOKEN:\n|${VALUE}`)).not.toContain(VALUE);
  });

  it('masks a value on the line after a trace line that ends in a quoted name (the state mask)', () => {
    expect(JSON.stringify(maskJevState({ a: `[Bash] curl -H "X-Api-Key:"\n${VALUE}` }))).not.toContain(VALUE);
  });

  it('masks a private key block that follows a name line', () => {
    const body = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC';
    const out = maskSecrets(`token:\n-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`);
    expect(out).not.toContain(body);
    expect(out).toContain('-----END PRIVATE KEY-----');
  });
});

describe('maskSecrets: a quoted private key on the line after its name', () => {
  // A key as source code: each `\n` is two characters, as in a JS string. The body has no digit, so no other rule reads it.
  const quotedKey = (q) => `const privateKey =\n  ${q}-----BEGIN PRIVATE KEY-----\\n${q} +\n  ${q}MIIEabc\\n${q} +\n  ${q}-----END PRIVATE KEY-----\\n${q};`;
  const BODY = 'MIIEabc';

  it.each([
    ['a double quote', '"'],
    ['a single quote', "'"],
    ['a backtick', '`'],
  ])('masks the key with %s, and a second pass changes nothing', (_label, q) => {
    const out = maskSecrets(quotedKey(q));
    expect(out).not.toContain(BODY);
    expect(out).toContain('PRIVATE KEY-----***-----END PRIVATE KEY-----');
    expect(maskSecrets(out)).toBe(out);
  });

  it('masks the key when a blank line comes between the name and the key', () => {
    const out = maskSecrets(quotedKey('"').replace('=\n  "', '=\n\n  "'));
    expect(out).not.toContain(BODY);
    expect(maskSecrets(out)).toBe(out);
  });

  it('masks a key that is cut before its END line, and a second pass changes nothing', () => {
    const out = maskSecrets('const privateKey =\n  "-----BEGIN PRIVATE KEY-----\\n" +\n  "MIIEabc\\n');
    expect(out).not.toContain(BODY);
    expect(out).toContain('PRIVATE KEY-----***');
    expect(maskSecrets(out)).toBe(out);
  });

  it('still masks a value after a name line when the value starts with "---', () => {
    expect(maskSplitValues('token:\n"---abcdef"')).toBe('token:\n"***"');
    expect(maskSecrets('token:\n"---abcdef"')).not.toContain('abcdef');
  });

  it('reads a quoted certificate header after a token name as a value: only a private key header is kept', () => {
    expect(maskSplitValues('token:\n"-----BEGIN CERTIFICATE-----"')).toBe('token:\n"*** ***"');
  });

  it.each([
    ['a double quote', 'password:\n"-----BEGIN PRIVATE KEY-----abc-----END PRIVATE KEY-----" Hunter2zz9'],
    ['no quote', 'password:\n-----BEGIN PRIVATE KEY-----abc-----END PRIVATE KEY----- Hunter2zz9'],
  ])('masks a secret after the END line of a key on the same line (%s)', (_label, text) => {
    const out = maskSecrets(text);
    expect(out).not.toContain('abc');
    expect(out).not.toContain('Hunter2zz9');
  });

  it('keeps the header of a key that a serialized line holds, masks its body, and a second pass changes nothing', () => {
    // The text as a JSON string writes it: each line break and each quote is a backslash and one character.
    const keyed = String.raw`token:\n\"-----BEGIN PRIVATE KEY-----***-----END PRIVATE KEY-----\"`;
    expect(maskSplitValues(keyed)).toBe(keyed);
    const out = maskSecrets(String.raw`token:\n\"-----BEGIN PRIVATE KEY-----abc-----END PRIVATE KEY-----\"`);
    expect(out).not.toContain('abc');
    expect(maskSecrets(out)).toBe(out);
  });

  it('shell-checks.mjs masks the key the same way, and a second pass changes nothing', () => {
    const out = shellChecksMaskSecrets(quotedKey('"'));
    expect(out).not.toContain(BODY);
    expect(shellChecksMaskSecrets(out)).toBe(out);
  });

  it('the task list masks the key after a secret name, and a second pass changes nothing', () => {
    const out = maskListText(quotedKey('"').replace('privateKey', 'token'));
    expect(out).not.toContain(BODY);
    expect(maskListText(out)).toBe(out);
  });

  it('parity control: the series copy keeps the quoted key body out of the text (the split rule itself is tested on maskSecrets above)', () => {
    expect(cleanForJevLong(quotedKey('"'))).not.toContain(BODY);
  });
});

describe('maskSecrets: provider key prefixes behind an underscore or a dash', () => {
  it('masks a gsk_ key with 20 characters behind an underscore', () => {
    expect(maskSecrets(`env_gsk_${BODY_20}`)).toBe('env_gsk_***');
  });

  it('keeps a gsk_ key with 19 characters behind an underscore (dev threshold is 20)', () => {
    expect(maskSecrets(`env_gsk_${BODY_19}`)).toBe(`env_gsk_${BODY_19}`);
  });

  it('masks an AKIA key behind an underscore', () => {
    expect(maskSecrets('env_AKIAIOSFODNN7EXAMPLE')).toBe('env_AKIA***');
  });

  it('masks a GitHub token behind an underscore', () => {
    expect(maskSecrets('DEPLOY_ghp_abcdefghij12')).toBe('DEPLOY_ghp_***');
  });

  it('masks an sk- key behind an underscore', () => {
    expect(maskSecrets(`env_sk-${'a'.repeat(12)}`)).toBe('env_sk-***');
  });

  it('masks an xoxb- token behind an underscore', () => {
    expect(maskSecrets('env_xoxb-abcdefghij')).toBe('env_xoxb-***');
  });

  it('keeps an xoxb- token with 9 characters behind an underscore (dev threshold is 10)', () => {
    expect(maskSecrets('env_xoxb-abcdefghi')).toBe('env_xoxb-abcdefghi');
  });

  it('masks an sk- key behind a dash', () => {
    expect(maskSecrets(`my-sk-ant-${'abcdefghijklmnop'}`)).toBe('my-sk-ant-***');
  });
});

describe('the split rule is one text in every file that holds it', () => {
  const MARK = '// A value on the line after its name';
  const readSource = (file) => readFileSync(new URL(`../../scripts/lib/${file}`, import.meta.url), 'utf8');
  // From the rule to the next block of the file (jev-mask.mjs and shell-checks.mjs keep it in their shared rules; jev-series-mask.mjs has no imports).
  const ruleOf = (file, end) => {
    const source = readSource(file);
    const from = source.indexOf(MARK);
    return source.slice(from, source.indexOf(end, from));
  };

  it('is the same in jev-mask.mjs, shell-checks.mjs and jev-series-mask.mjs', () => {
    const rule = ruleOf('jev-mask.mjs', '// A field key that holds JSON');
    expect(rule).toContain('function maskSplitValues(');
    expect(ruleOf('shell-checks.mjs', '// A field key that holds JSON')).toBe(rule);
    expect(ruleOf('jev-series-mask.mjs', 'function maskSecrets(text) {')).toBe(rule);
  });
});

describe('no false positives on ordinary text', () => {
  it.each([
    'my_sk_helper_function()',
    'gsk_renderer_init_function',
    'npm_config_registry_url',
    'hf_model_loader_path',
    'AKIA_ROUTE_TABLE_NAME',
    'ASIA_CONTEXT_NAME',
    'pk_ref_count',
  ])('keeps the ordinary identifier %s', (sample) => {
    expect(maskSecrets(sample)).toBe(sample);
  });

  it('keeps a code line with a secret-named constant and its value on one line', () => {
    const text = "const API_KEY_NAME = 'x';\nconst build_step_count = 3;";
    expect(maskSplitValues(text)).toBe(text);
  });

  it('keeps a secret-named word without a separator before a line break', () => {
    const text = 'the token_store module\nreset_all_counters now';
    expect(maskSplitValues(text)).toBe(text);
    expect(maskSecrets(text)).toBe(text);
  });

  it('keeps prose and identifiers with no secret name in the text', () => {
    const text = 'Run the build_step first.\nNext: tests_pass_count';
    expect(maskSecrets(text)).toBe(text);
  });
});

describe('the other copies read the same rules', () => {
  const samples = [
    `credentials:\\n"${VALUE}"`,
    `TOKEN:\n|${VALUE}`,
    `env_gsk_${BODY_20}`,
    'DEPLOY_ghp_abcdefghij12',
    'env_AKIAIOSFODNN7EXAMPLE',
    `env_sk-${'a'.repeat(12)}`,
  ];

  it('shell-checks.mjs masks the same text as jev-mask.mjs', () => {
    for (const sample of samples) expect({ sample, out: shellChecksMaskSecrets(sample) }).toEqual({ sample, out: maskSecrets(sample) });
  });

  it('the task list masks a gsk_ key behind an underscore', () => {
    expect(maskListText(`env_gsk_${BODY_20}`)).toBe('env_gsk_***');
  });

  it('the task list masks a value on the line after its name', () => {
    expect(maskListText(`TOKEN:\n|${VALUE}`)).not.toContain(VALUE);
  });

  it('the series mask masks an hf_ token behind an underscore', () => {
    expect(cleanForJevLong(`env_hf_${'a1'.repeat(10)}`)).toBe('env_hf_***');
  });

  it('the series mask masks an sk- key behind an underscore', () => {
    expect(cleanForJevLong(`env_sk-${'a'.repeat(12)}`)).toBe('env_sk-***');
  });

  it('the series mask masks a value on the line after its name', () => {
    expect(cleanForJevLong(`credentials:\\n"${VALUE}"`)).not.toContain(VALUE);
  });
});
