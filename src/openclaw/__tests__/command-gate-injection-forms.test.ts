import { describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { wakeCommandGateway } from '../dispatcher.js';

// Real execution: the value tries to create a marker file if a shell ever parses it.
const dir = mkdtempSync(join(tmpdir(), 'omc-gate-forms-'));
const marker = join(dir, 'pwned');
const value = `x; touch ${marker}`;
// A template read a second time gets the value with `;` replaced by a space.
const literal = `x  touch ${marker}`;
const bin = join(dir, 'bin');
mkdirSync(bin);

// Each case writes to its own output file, so cases cannot be confused with one another.
function outFor(name: string): string {
  return join(dir, `out-${name.replace(/[^a-z0-9]+/gi, '-')}.txt`);
}

function run(command: string, input = value) {
  return wakeCommandGateway('gw', { type: 'command', command } as never, { text: input });
}

// Fake command on PATH that records its arguments, one per line, in a file named after it.
function recorder(name: string): string {
  const record = join(dir, `args-${name}.txt`);
  writeFileSync(join(bin, name), `#!/bin/sh\nprintf '%s\\n' "$@" > ${record}\n`);
  chmodSync(join(bin, name), 0o755);
  return record;
}

// Fake ssh that runs its arguments through sh -c, as a remote shell does.
writeFileSync(join(bin, 'ssh'), '#!/bin/sh\nshift\nsh -c "$*"\n');
chmodSync(join(bin, 'ssh'), 0o755);

// Script that prints its first argument.
const hook = join(dir, 'hook.sh');
writeFileSync(hook, 'printf \'%s\\n\' "$1"\n');

describe('OpenClaw command gate: templates read again as code get the sanitized value', () => {
  it.each([
    ['sh -c in double quotes', (out: string) => `sh -c "printf '%s' {{text}} > ${out}"`],
    ['sh -c in single quotes', (out: string) => `sh -c 'printf "%s" {{text}} > ${out}'`],
    ['bash -c', (out: string) => `bash -c "printf '%s' {{text}} > ${out}"`],
    ['absolute path to sh', (out: string) => `/bin/sh -c "printf '%s' {{text}} > ${out}"`],
    ['command substitution inside sh -c', (out: string) => `sh -c "$(printf 'echo %s' {{text}})" > ${out}`],
    ['sh -c inside command substitution', (out: string) => `printf '%s' "$(sh -c 'printf %s {{text}}')" > ${out}`],
    ['eval', (out: string) => `eval "printf '%s' {{text}} > ${out}"`],
  ])('%s', async (name, build) => {
    const out = outFor(name);
    const result = await run(build(out));
    expect(result.success).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it('arithmetic expansion in the template', async () => {
    const out = outFor('arithmetic');
    const result = await run(`printf '%s %s\\n' "$(( 1 + 1 ))" {{text}} > ${out}`);
    expect(result.success).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(out, 'utf8')).toBe(`2 ${literal}\n`);
  });

  it('awk program', async () => {
    const out = outFor('awk');
    const result = await run(`awk 'BEGIN{print "{{text}}"}' > ${out}`);
    expect(result.success).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(out, 'utf8')).toBe(`${literal}\n`);
  });

  it.each([
    ['quoted delimiter', (out: string) => `cat <<'EOF' > ${out}\nplain words {{text}}\nEOF`],
    ['escaped delimiter', (out: string) => `cat <<\\EOF > ${out}\nplain words {{text}}\nEOF`],
    ['bare delimiter', (out: string) => `cat <<EOF > ${out}\nplain words {{text}}\nEOF`],
  ])('here-document with a %s', async (name, build) => {
    const out = outFor(name);
    const result = await run(build(out));
    expect(result.success).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(out, 'utf8')).toBe(`plain words '${literal}'\n`);
  });

  it('ssh on PATH runs its arguments through sh -c without the raw value', async () => {
    const out = outFor('ssh-path');
    const result = await run(`PATH=${bin}:$PATH ssh host 2>&1 echo {{text}} > ${out}`);
    expect(result.success).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(out, 'utf8')).toBe(`x touch ${marker}\n`);
  });

  it('ssh defined as a shell function', async () => {
    const out = outFor('ssh-function');
    const result = await run(`ssh() { shift; sh -c "$*"; }; ssh host 2>&1 echo {{text}} > ${out}`);
    expect(result.success).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(out, 'utf8')).toBe(`x touch ${marker}\n`);
  });

  it('a quoted word that names a shell still switches the whole template', async () => {
    const out = outFor('quoted-ssh-word');
    const result = await run(`echo "connect via ssh now" {{text}} > ${out}`);
    expect(result.success).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(out, 'utf8')).toBe(`connect via ssh now ${literal}\n`);
  });

  it.each([
    ['su', ['root', '-c']],
    ['sudo', ['-u', 'root']],
    ['doas', []],
    ['runuser', ['-c']],
    ['xargs', ['-0']],
    ['watch', ['notify']],
    ['flock', ['f', '-c']],
    ['parallel', []],
    ['tmux', ['new-window']],
    ['screen', ['-X']],
    ['osascript', ['-e']],
    ['awk', []],
    ['gawk', []],
    ['mawk', []],
    ['cmd', ['/c']],
    ['powershell', ['-Command']],
    ['pwsh', ['-Command']],
    ['python', ['-c']],
    ['python3', ['-c']],
    ['python3.12', ['-c']],
    ['node', ['-e']],
    ['nodejs', ['-e']],
    ['deno', ['eval']],
    ['bun', ['-e']],
    ['perl', ['-pe']],
    ['ruby', ['-e']],
    ['php', ['-r']],
  ])('%s receives the sanitized value as its argument', async (name, preArgs) => {
    const record = recorder(name);
    const result = await run(`PATH=${bin}:$PATH ${name} ${preArgs.join(' ')} {{text}}`);
    expect(result.success).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(record, 'utf8')).toBe([...preArgs, literal].join('\n') + '\n');
  });
});

describe('OpenClaw command gate: a value read once keeps its exact text', () => {
  it.each([
    ['plain', (out: string) => `printf '%s\\n' {{text}} > ${out}`],
    ['double quotes', (out: string) => `printf '%s\\n' "{{text}}" > ${out}`],
    ['single quotes', (out: string) => `printf '%s\\n' '{{text}}' > ${out}`],
    ['command substitution', (out: string) => `printf '%s\\n' "$(printf '%s' {{text}})" > ${out}`],
    ['backticks', (out: string) => `printf '%s\\n' \`printf '%s' {{text}}\` > ${out}`],
  ])('%s', async (name, build) => {
    const out = outFor(name);
    const result = await run(build(out));
    expect(result.success).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(out, 'utf8')).toBe(`${value}\n`);
  });

  it('a script file after bash receives the exact value, with an apostrophe and a dollar sign', async () => {
    const out = outFor('bash-script');
    const exact = "it's $HOME; x";
    const result = await run(`bash ${hook} "{{text}}" > ${out}`, exact);
    expect(result.success).toBe(true);
    expect(readFileSync(out, 'utf8')).toBe(`${exact}\n`);
  });

  it('a script file after sh receives the exact value', async () => {
    const out = outFor('sh-script');
    const exact = "it's $HOME; x";
    const result = await run(`sh ${hook} {{text}} > ${out}`, exact);
    expect(result.success).toBe(true);
    expect(readFileSync(out, 'utf8')).toBe(`${exact}\n`);
  });

  it('powershell -File receives the exact value', async () => {
    const record = recorder('powershell');
    const result = await run(`PATH=${bin}:$PATH powershell -File ${hook} {{text}}`);
    expect(result.success).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(record, 'utf8')).toBe(`-File\n${hook}\n${value}\n`);
  });
});
