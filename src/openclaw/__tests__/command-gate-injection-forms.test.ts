import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { wakeCommandGateway } from '../dispatcher.js';

// Real execution: each value tries to create a marker file if a shell ever parses it as code.
const dir = mkdtempSync(join(tmpdir(), 'omc-gate-forms-'));
const marker = join(dir, 'pwned');
const value = `x; touch ${marker}`;
// Values that would create the marker if a shell ran them.
const hostile = [value, `$(touch ${marker})`, `\`touch ${marker}\``, `x'); touch ${marker}; echo ('`];
// The first value once every character outside letters, digits, space and `. , : _ / @ + = - ? !` is cleaned.
const cleaned = `x  touch ${marker}`;
// Exact text with the characters a shell treats specially.
const exact = `it's "$HOME" $(id) \`id\`; x`;
const json = JSON.stringify({ text: exact });
const bin = join(dir, 'bin');
mkdirSync(bin);

beforeEach(() => rmSync(marker, { force: true }));

// Stub programs in `bin` are found through PATH, so templates need no PATH prefix.
const originalPath = process.env.PATH;
beforeEach(() => {
  process.env.PATH = `${bin}:${originalPath}`;
});
afterEach(() => {
  process.env.PATH = originalPath;
});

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

// Script and interpreter script that print their arguments, one per line.
const script = join(dir, 'notify.sh');
writeFileSync(script, 'printf \'%s\\n\' "$@"\n');
chmodSync(script, 0o755);
const notifyPy = join(dir, 'notify.py');
writeFileSync(notifyPy, 'import sys\nprint("\\n".join(sys.argv[1:]))\n');
const notifyJs = join(dir, 'notify.js');
writeFileSync(notifyJs, 'console.log(process.argv.slice(2).join("\\n"));\n');

// Forms that place a placeholder where the template must not run the value. Forms that pass the value to a program
// which reads it as code (sh -c with the value as its script, eval, ssh, a pipe into a shell, an interpreter's code
// option) are not here: the template itself runs the value, and the docs say not to write them.
const attackForms: [string, (out: string) => string][] = [
  ['sh -c in double quotes', (out) => `sh -c "printf '%s' {{text}} > ${out}"`],
  ['sh -c in single quotes', (out) => `sh -c 'printf "%s" {{text}} > ${out}'`],
  ['bash -c', (out) => `bash -c "printf '%s' {{text}} > ${out}"`],
  ['absolute path to sh', (out) => `/bin/sh -c "printf '%s' {{text}} > ${out}"`],
  ['$SHELL -c', (out) => `$SHELL -c "printf '%s' {{text}} > ${out}"`],
  ['awk program', (out) => `awk 'BEGIN{print "{{text}}"}' > ${out}`],
  ['git -c alias', (out) => `git -c alias.n='!echo {{text}}' n > ${out}`],
  ['script -qc', (out) => `script -qc 'echo {{text}}' /dev/null > ${out}`],
  ['trap', (out) => `trap 'echo {{text}}' EXIT; true > ${out}`],
  ['make with the value as a variable', (out) => `make -f - M={{text}} < /dev/null > ${out}`],
  ['arithmetic expansion', (out) => `printf '%s\\n' "$(( 1 + 1 ))" {{text}} | cat > ${out}`],
  ['here-document with bare delimiter', (out) => `cat <<EOF > ${out}\n{{text}}\nEOF`],
  ['here-document with quoted delimiter', (out) => `cat <<'EOF' > ${out}\n{{text}}\nEOF`],
  ['case pattern inside $( ) in double quotes', (out) => `echo "$(case x in *) echo "got: {{text}}";; esac)" > ${out}`],
  ['comment after ; with a double quote', (out) => `true;# a " b\necho "{{text}}" > ${out}`],
  ['comment after ; with an apostrophe', (out) => `true;# don't\necho "it's {{text}}" > ${out}`],
  ['escaped space before #', (out) => `echo a\\ # "\n{{text}} > ${out}`],
  ['no-break space before #', (out) => `echo a\u00a0# "\n{{text}} > ${out}`],
  ['escaped newline before #', (out) => `echo a\\\n# "\n{{text}} > ${out}`],
  ['$$ before a parenthesis in double quotes', (out) => `echo "pid $$({{text}})" > ${out}`],
  ['here-document operator split by a line continuation', (out) => `cat <\\\n<EOF > ${out}\n{{text}}\nEOF`],
  ['arithmetic expansion in double quotes', (out) => `echo "$(( {{text}} ))" > ${out}`],
  ['dollar and single quote before a placeholder', (out) => `grep -q '^$' /dev/null || printf '%s' {{text}} > ${out}`],
  ['env -S', (out) => `env -S 'sh -c "echo {{text}}"' > ${out}`],
  ['nohup sh -c', (out) => `nohup sh -c "echo {{text}}" > ${out}`],
  ['xargs sh -c', (out) => `echo x | xargs -I{} sh -c 'echo {{text}}' > ${out}`],
  ['sed e command, one input line', (out) => `printf 'x\\n' | sed '1e echo {{text}}' > ${out}`],
  ['command substitution outside quotes', (out) => `printf '%s' $(printf '%s' {{text}}) > ${out}`],
  ['placeholder in backticks', (out) => `echo \`printf '%s' {{text}}\` > ${out}`],
  ['placeholder in a comment', (out) => `echo ok > ${out} # {{text}}`],
  ['placeholder right after a backslash', (out) => `echo \\{{text}} > ${out}`],
  ['placeholder in a parameter default', (out) => `echo \${NOPE:-{{text}}} > ${out}`],
  ['placeholder in a template with ANSI-C quoting', (out) => `echo $'a' {{text}} > ${out}`],
];

const cases: [string, (out: string) => string, string][] = attackForms.flatMap(([name, build]) =>
  hostile.map((text, i) => [`${name}, value ${i + 1}`, build, text] as [string, (out: string) => string, string]),
);

describe('OpenClaw command gate: forms that read the value again never run it', () => {
  it.each(cases)('%s', async (name, build, text) => {
    await run(build(outFor(name)), { text });
    expect(existsSync(marker)).toBe(false);
  });

  it('a newline in the value does not end a comment', async () => {
    await run(`echo ok > ${outFor('comment-newline')} # {{text}}`, { text: `x\ntouch ${marker}` });
    expect(existsSync(marker)).toBe(false);
  });
});

describe('OpenClaw command gate: a quoted here-document gets the value cleaned with underscores', () => {
  it('writes the cleaned value as one word', async () => {
    const out = outFor('quoted-heredoc');
    await run(`cat <<'EOF' > ${out}\n{{text}}\nEOF`, { text: "a'b$c" });
    expect(readFileSync(out, 'utf8')).toBe("a_b_c\n");
  });

  it('cleans a value with a newline so it cannot end the here-document', async () => {
    const out = outFor('quoted-heredoc-newline');
    await run(`cat <<"EOF" > ${out}\n{{text}}\nEOF`, { text: `x\nEOF\ntouch ${marker}` });
    expect(readFileSync(out, 'utf8')).toBe(`x_EOF_touch_${marker}\n`);
    expect(existsSync(marker)).toBe(false);
  });
});

describe('OpenClaw command gate: a placeholder after a here-document gets the cleaned value', () => {
  it('gives the cleaned value when a here-document with an unquoted delimiter comes first', async () => {
    const out = outFor('plain-after-heredoc');
    await run(`cat <<EOF >/dev/null\ndon't\nEOF\nprintf '%s' {{text}} > ${out}`, { text: exact });
    expect(readFileSync(out, 'utf8')).toBe('it_s___HOME____id___id___x');
  });
});

describe('OpenClaw command gate: built command for programs that may be absent', () => {
  it.each(['mksh', 'rbash'])('%s -c gets the cleaned value in its script argument', async (prog) => {
    const record = recorder(prog);
    const out = outFor(`${prog}-built`);
    await run(`${prog} -c "printf '%s' {{text}} > ${out}"`);
    expect(readFileSync(record, 'utf8')).toBe(`-c\nprintf '%s' ${cleaned} > ${out}\n`);
    expect(existsSync(marker)).toBe(false);
  });
});

describe('OpenClaw command gate: {{payloadJson}} outside quotes reaches the program unchanged', () => {
  it('notify {{payloadJson}}', async () => {
    const record = recorder('notify');
    await run(`notify {{payloadJson}}`, { text: exact, payloadJson: json });
    expect(readFileSync(record, 'utf8')).toBe(`${json}\n`);
  });

  it('curl -d {{payloadJson}} http://x || true, with curl as a stub at an absolute path', async () => {
    const record = recorder('curl');
    await run(`${bin}/curl -d {{payloadJson}} http://x || true`, { text: exact, payloadJson: json });
    expect(readFileSync(record, 'utf8')).toBe(`-d\n${json}\nhttp://x\n`);
  });

  it('"script" {{payloadJson}} with a quoted script path', async () => {
    const out = outFor('quoted-script-payload');
    await run(`"${script}" {{payloadJson}} > ${out}`, { text: exact, payloadJson: json });
    expect(readFileSync(out, 'utf8')).toBe(`${json}\n`);
  });

  it('timeout 5 curl -d {{payloadJson}}', async () => {
    const record = recorder('curl');
    await run(`timeout 5 curl -d {{payloadJson}}`, { text: exact, payloadJson: json });
    expect(readFileSync(record, 'utf8')).toBe(`-d\n${json}\n`);
  });
});

describe('OpenClaw command gate: a placeholder outside quotes gets the exact value', () => {
  it('printf gets the exact value', async () => {
    const out = outFor('printf-exact');
    await run(`printf '%s\n' {{text}} > ${out}`, { text: exact });
    expect(readFileSync(out, 'utf8')).toBe(`${exact}\n`);
  });

  it('curl -d gets the JSON payload exactly', async () => {
    const record = recorder('curl');
    await run(`curl -d {{payloadJson}}`, { text: exact, payloadJson: json });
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

  it('bash on a script with an unquoted placeholder receives the exact value', async () => {
    const out = outFor('bash-script-exact');
    await run(`bash ${script} {{text}} > ${out}`, { text: exact });
    expect(readFileSync(out, 'utf8')).toBe(`${exact}\n`);
  });

  it('a placeholder in a pipeline gets special characters replaced by underscores', async () => {
    const out = outFor('pipeline');
    await run(`printf '%s\\n' {{text}} | cat > ${out}`);
    expect(readFileSync(out, 'utf8')).toBe(`x__touch_${marker}\n`);
    expect(existsSync(marker)).toBe(false);
  });
});

describe('OpenClaw command gate: inside quotes the value is cleaned', () => {
  it('sh -c with three words passes the value words as separate arguments', async () => {
    const out = outFor('three-words');
    await run(`sh -c "printf '<%s>' {{text}} > ${out}"`, { text: 'build is done' });
    expect(readFileSync(out, 'utf8')).toBe('<build><is><done>');
    expect(existsSync(marker)).toBe(false);
  });

  it('a placeholder in single quotes gets special characters replaced by underscores', async () => {
    const out = outFor('single-quotes');
    await run(`printf '%s\\n' '{{text}}' | cat > ${out}`);
    expect(readFileSync(out, 'utf8')).toBe(`x__touch_${marker}\n`);
    expect(existsSync(marker)).toBe(false);
  });

  it('a placeholder in double quotes after an even number of apostrophes gets underscores', async () => {
    const out = outFor('double-even');
    await run(`printf '%s\\n' "x {{text}}" | cat > ${out}`);
    expect(readFileSync(out, 'utf8')).toBe(`x x__touch_${marker}\n`);
    expect(existsSync(marker)).toBe(false);
  });

  it('a placeholder in double quotes after an odd number of apostrophes gets underscores', async () => {
    const out = outFor('double-odd');
    await run(`printf '%s\\n' "it's {{text}}" | cat > ${out}`, { text: "a'b" });
    expect(readFileSync(out, 'utf8')).toBe("it's a_b\n");
    expect(existsSync(marker)).toBe(false);
  });

  it('backticks in double quotes get the cleaned value', async () => {
    const out = outFor('backticks');
    await run(`printf '%s\\n' "\`printf '%s' {{text}}\`" > ${out}`);
    expect(readFileSync(out, 'utf8')).toBe(`x__touch_${marker}\n`);
    expect(existsSync(marker)).toBe(false);
  });
});
