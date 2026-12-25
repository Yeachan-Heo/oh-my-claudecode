import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { wakeCommandGateway } from '../dispatcher.js';

// Real execution: the value tries to create a marker file if a shell ever parses it.
const dir = mkdtempSync(join(tmpdir(), 'omc-gate-forms-'));
const marker = join(dir, 'pwned');
const value = `x; touch ${marker}`;

// Each case writes to its own output file, so a refused case cannot be confused with one that ran.
function outFor(name: string): string {
  return join(dir, `${name.replace(/[^a-z0-9]+/gi, '-')}.txt`);
}

function run(command: string) {
  return wakeCommandGateway('gw', { type: 'command', command } as never, { text: value });
}

describe('OpenClaw command gate: forms that pass the value as data', () => {
  it.each([
    ['plain', (out: string) => `printf '%s\\n' {{text}} > ${out}`],
    ['double quotes', (out: string) => `printf '%s\\n' "{{text}}" > ${out}`],
    ['single quotes', (out: string) => `printf '%s\\n' '{{text}}' > ${out}`],
    ['command substitution', (out: string) => `printf '%s\\n' "$(printf '%s' {{text}})" > ${out}`],
    ['backticks', (out: string) => `printf '%s\\n' \`printf '%s' {{text}}\` > ${out}`],
    ['here-string', (out: string) => `cat <<< {{text}} > ${out}`],
    [
      'closed substitution and ssh word in another segment',
      (out: string) =>
        `printf '%s\\n' "$(printf tok)" > /dev/null; printf 'ssh\\n' > /dev/null; printf '%s\\n' {{text}} > ${out}`,
    ],
    [
      'author-written environment reference in sh -c',
      (out: string) => `sh -c 'printf "%s\\n" "$OPENCLAW_VAR_text" > ${out}'`,
    ],
    [
      'placeholder after a here-document ends',
      (out: string) => `cat <<'EOF' > /dev/null\nplain text\nEOF\nprintf '%s\\n' {{text}} > ${out}`,
    ],
  ])('%s', async (name, build) => {
    const out = outFor(name);
    const result = await run(build(out));
    expect(result.success).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(out, 'utf8')).toBe(`${value}\n`);
  });
});

describe('OpenClaw command gate: a quoted word that names a shell is data', () => {
  it('passes the value after an echo whose quoted text mentions ssh', async () => {
    const out = outFor('quoted-ssh-word');
    const result = await run(`echo "connect via ssh now" {{text}} > ${out}`);
    expect(result.success).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(out, 'utf8')).toBe(`connect via ssh now ${value}\n`);
  });
});

describe('OpenClaw command gate: placeholders after a nested shell, remote or code interpreter are refused', () => {
  it.each([
    ['sh -c argument', (out: string) => `sh -c "printf '%s' {{text}} > ${out}"`],
    ['sh -c argument in single quotes', (out: string) => `sh -c 'printf "%s" {{text}} > ${out}'`],
    ['bash -c argument', (out: string) => `bash -c "printf '%s' {{text}} > ${out}"`],
    ['absolute path to a shell', (out: string) => `/bin/sh -c "printf '%s' {{text}} > ${out}"`],
    ['quoted path with exe suffix', (_out: string) => `"C:\\Windows\\System32\\cmd.exe" /c {{text}}`],
    ['eval', (out: string) => `eval "printf '%s' {{text}} > ${out}"`],
    ['ssh', (_out: string) => `ssh example.invalid printf '%s' {{text}}`],
    ['su', (_out: string) => `su root -c {{text}}`],
    ['powershell', (_out: string) => `powershell -Command {{text}}`],
    ['python3 with -c', (_out: string) => `python3 -c "print({{text}})"`],
    ['perl -e', (_out: string) => `perl -e {{text}}`],
    ['php -r', (_out: string) => `php -r {{text}}`],
    ['sh -c inside command substitution', (out: string) => `printf '%s' "$(sh -c 'printf %s {{text}}')" > ${out}`],
    ['heredoc with quoted delimiter', (out: string) => `cat <<'EOF' > ${out}\n{{text}}\nEOF`],
    ['heredoc with bare delimiter', (out: string) => `cat <<EOF > ${out}\n{{text}}\nEOF`],
    ['heredoc with dash and tab-stripped delimiter', (out: string) => `cat <<-EOF > ${out}\n\t{{text}}\n\tEOF`],
  ])('%s', async (_name, build) => {
    const out = outFor(_name);
    const result = await run(build(out));
    expect(result.success).toBe(false);
    expect(result.error).toContain('OPENCLAW_VAR_text');
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(out)).toBe(false);
  });
});
