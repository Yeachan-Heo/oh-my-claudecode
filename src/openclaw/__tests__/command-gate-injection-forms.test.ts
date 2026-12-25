import { beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { wakeCommandGateway } from '../dispatcher.js';

// Real execution: the value tries to create a marker file if a shell ever parses it.
const dir = mkdtempSync(join(tmpdir(), 'omc-gate-forms-'));
const marker = join(dir, 'pwned');
const value = `x; touch ${marker}`;
// The value once every character outside letters, digits, space and `. , : _ / @ + = - ? !` is cleaned.
const cleaned = `x  touch ${marker}`;
// Exact text with the characters a shell treats specially.
const exact = `it's "$HOME" $(id) \`id\`; x`;
const json = JSON.stringify({ text: exact });
const bin = join(dir, 'bin');
mkdirSync(bin);

beforeEach(() => rmSync(marker, { force: true }));

// Each case writes to its own output file, so cases cannot be confused with one another.
function outFor(name: string): string {
  return join(dir, `out-${name.replace(/[^a-z0-9]+/gi, '-')}.txt`);
}

function run(command: string, variables: Record<string, string> = { text: value }) {
  return wakeCommandGateway('gw', { type: 'command', command } as never, variables);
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

// Script and interpreter scripts that print their arguments, one per line.
const script = join(dir, 'notify.sh');
writeFileSync(script, 'printf \'%s\\n\' "$@"\n');
chmodSync(script, 0o755);
const notifyPy = join(dir, 'notify.py');
writeFileSync(notifyPy, 'import sys\nprint("\\n".join(sys.argv[1:]))\n');
const notifyJs = join(dir, 'notify.js');
writeFileSync(notifyJs, 'console.log(process.argv.slice(2).join("\\n"));\n');

// Forms from the review. Each one would run the value if it were read as code.
const attackForms: [string, (out: string) => string][] = [
  ['sh -c with command substitution', (out) => `sh -c "$(printf 'echo %s' {{text}})" > ${out}`],
  ['sh -c printf in double quotes', (out) => `sh -c "printf '%s' {{text}} > ${out}"`],
  ['sh -c printf in single quotes', (out) => `sh -c 'printf "%s" {{text}} > ${out}'`],
  ['bash -c', (out) => `bash -c "printf '%s' {{text}} > ${out}"`],
  ['absolute path to sh', (out) => `/bin/sh -c "printf '%s' {{text}} > ${out}"`],
  ['$SHELL -c', (out) => `$SHELL -c "printf '%s' {{text}} > ${out}"`],
  ['eval', (out) => `eval "printf '%s' {{text}} > ${out}"`],
  ['ssh on PATH', (out) => `PATH=${bin}:$PATH ssh host 2>&1 echo {{text}} > ${out}`],
  ['ssh as shell function', (out) => `ssh() { shift; sh -c "$*"; }; ssh host 2>&1 echo {{text}} > ${out}`],
  ['awk program', (out) => `awk 'BEGIN{print "{{text}}"}' > ${out}`],
  ['git -c alias', (out) => `git -c alias.n='!echo {{text}}' n > ${out}`],
  ['script -qc', (out) => `script -qc 'echo {{text}}' /dev/null > ${out}`],
  ['trap', (out) => `trap 'echo {{text}}' EXIT; true > ${out}`],
  ['make with the value as a variable', (out) => `make -f - M={{text}} < /dev/null > ${out}`],
  ['arithmetic expansion', (out) => `printf '%s\\n' "$(( 1 + 1 ))" {{text}} | cat > ${out}`],
  ['here-document with bare delimiter', (out) => `cat <<EOF > ${out}\n{{text}}\nEOF`],
  ['here-document with quoted delimiter', (out) => `cat <<'EOF' > ${out}\n{{text}}\nEOF`],
  ['env -S', (out) => `env -S 'sh -c "echo {{text}}"' > ${out}`],
  ['nohup sh -c', (out) => `nohup sh -c "echo {{text}}" > ${out}`],
  ['xargs sh -c', (out) => `echo x | xargs -I{} sh -c 'echo {{text}}' > ${out}`],
  ['sed e command', (out) => `sed '1e echo {{text}}' /dev/null > ${out}`],
  ['perl -e', (out) => `perl -e {{text}} > ${out}`],
  ['node -e', (out) => `node -e {{text}} > ${out}`],
  ['python3 -c', (out) => `python3 -c {{text}} > ${out}`],
  ['pipe into sh', (out) => `echo {{text}} | sh > ${out}`],
  ['command substitution outside quotes', (out) => `printf '%s' $(printf '%s' {{text}}) > ${out}`],
  ['here-document read by sh', (out) => `sh <<EOF\necho {{text}} > ${out}\nEOF`],
  ['mksh -c', (out) => `mksh -c "printf '%s' {{text}} > ${out}"`],
  ['rbash -c', (out) => `rbash -c "printf '%s' {{text}} > ${out}"`],
  ['lua -e', (out) => `lua -e {{text}} > ${out}`],
  ['bun --print', (out) => `bun --print {{text}} > ${out}`],
];

describe('OpenClaw command gate: forms that read the value again never run it', () => {
  it.each(attackForms)('%s', async (name, build) => {
    await run(build(outFor(name)));
    expect(existsSync(marker)).toBe(false);
  });
});

describe('OpenClaw command gate: a simple command gets the exact value', () => {
  it('printf passes the exact value as one argument', async () => {
    const out = outFor('printf-exact');
    await run(`printf '%s\\n' {{text}} > ${out}`, { text: exact });
    expect(readFileSync(out, 'utf8')).toBe(`${exact}\n`);
  });

  it('curl -d gets the JSON payload exactly', async () => {
    const record = recorder('curl');
    await run(`PATH=${bin}:$PATH curl -d {{payloadJson}}`, { text: exact, payloadJson: json });
    expect(readFileSync(record, 'utf8')).toBe(`-d\n${json}\n`);
  });

  it('a script file receives the exact value', async () => {
    const out = outFor('script-exact');
    await run(`${script} {{text}} > ${out}`, { text: exact });
    expect(readFileSync(out, 'utf8')).toBe(`${exact}\n`);
  });

  it('python3 notify.py -c cfg.toml {{text}} receives the exact value', async () => {
    const out = outFor('python-exact');
    await run(`python3 ${notifyPy} -c cfg.toml {{text}} > ${out}`, { text: exact });
    expect(readFileSync(out, 'utf8')).toBe(`-c\ncfg.toml\n${exact}\n`);
  });

  it('node notify.js -p {{text}} receives the exact value', async () => {
    const out = outFor('node-exact');
    await run(`node ${notifyJs} -p {{text}} > ${out}`, { text: exact });
    expect(readFileSync(out, 'utf8')).toBe(`-p\n${exact}\n`);
  });

  it('bash on a script with a quoted placeholder receives the exact value', async () => {
    const out = outFor('bash-script-exact');
    await run(`bash ${script} "{{text}}" > ${out}`, { text: exact });
    expect(readFileSync(out, 'utf8')).toBe(`${exact}\n`);
  });
});

describe('OpenClaw command gate: other templates get the cleaned value in their position', () => {
  it('sh -c with three words passes one argument', async () => {
    const out = outFor('three-words');
    await run(`sh -c "printf '<%s>' {{text}} > ${out}"`, { text: 'build is done' });
    expect(readFileSync(out, 'utf8')).toBe('<build is done>');
  });

  it('a placeholder in a pipeline is quoted and cleaned', async () => {
    const out = outFor('pipeline');
    await run(`printf '%s\\n' {{text}} | cat > ${out}`);
    expect(readFileSync(out, 'utf8')).toBe(`${cleaned}\n`);
  });

  it('a placeholder in single quotes is cleaned and not quoted again', async () => {
    const out = outFor('single-quotes');
    await run(`printf '%s\\n' '{{text}}' | cat > ${out}`);
    expect(readFileSync(out, 'utf8')).toBe(`${cleaned}\n`);
  });

  it('a placeholder in double quotes after an even number of apostrophes is quoted', async () => {
    const out = outFor('double-even');
    await run(`printf '%s\\n' "x {{text}}" | cat > ${out}`);
    expect(readFileSync(out, 'utf8')).toBe(`x '${cleaned}'\n`);
  });

  it('a placeholder in double quotes after an odd number of apostrophes is written bare', async () => {
    const out = outFor('double-odd');
    await run(`printf '%s\\n' "it's {{text}}" | cat > ${out}`, { text: "a'b" });
    expect(readFileSync(out, 'utf8')).toBe('it\'s a\u2019b\n');
  });

  it('backticks in double quotes get the cleaned value', async () => {
    const out = outFor('backticks');
    await run(`printf '%s\\n' "\`printf '%s' {{text}}\`" > ${out}`);
    expect(readFileSync(out, 'utf8')).toBe(`${cleaned}\n`);
  });
});
