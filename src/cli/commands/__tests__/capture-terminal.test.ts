import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureTeamPane } from '../../../team/tmux-session.js';
import { captureTerminalCommand, sgrToHtml } from '../capture-terminal.js';

vi.mock('../../../team/tmux-session.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../team/tmux-session.js')>();
  return { ...actual, captureTeamPane: vi.fn(async () => 'herdr pane text\n') };
});

const EVIDENCE_FILES = ['metadata.json', 'terminal-ansi.txt', 'terminal.html', 'terminal.txt'];

let tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'omc-capture-terminal-'));
  tempDirs.push(dir);
  return dir;
}

describe('sgrToHtml', () => {
  it('closes the colour span on the reset sequence', () => {
    expect(sgrToHtml('\x1b[31mred\x1b[0m plain')).toBe('<span style="color:#cd0000">red</span> plain');
  });

  it('escapes < and & in the text', () => {
    expect(sgrToHtml('a < b & c')).toBe('a &lt; b &amp; c');
  });

  it('restores the default foreground with 39 and the default background with 49', () => {
    expect(sgrToHtml('\x1b[31;42mx\x1b[39my\x1b[49mz')).toBe(
      '<span style="color:#cd0000;background-color:#00cd00">x</span><span style="background-color:#00cd00">y</span>z',
    );
  });

  it('reads a 256-colour foreground group and keeps the parameters after it', () => {
    expect(sgrToHtml('\x1b[38;5;196mred\x1b[0m')).toBe('<span style="color:rgb(255,0,0)">red</span>');
    expect(sgrToHtml('\x1b[38;5;1;1mx\x1b[0m')).toBe('<span style="color:#cd0000;font-weight:bold">x</span>');
  });

  it('reads a truecolour foreground whose channel values are not SGR codes', () => {
    expect(sgrToHtml('\x1b[38;2;0;1;30mx\x1b[0m')).toBe('<span style="color:rgb(0,1,30)">x</span>');
  });

  it('renders the background of 16-colour, 256-colour and truecolour sequences', () => {
    expect(sgrToHtml('\x1b[42mx\x1b[0m')).toBe('<span style="background-color:#00cd00">x</span>');
    expect(sgrToHtml('\x1b[48;5;21mx\x1b[0m')).toBe('<span style="background-color:rgb(0,0,255)">x</span>');
    expect(sgrToHtml('\x1b[48;2;10;20;30mx\x1b[0m')).toBe('<span style="background-color:rgb(10,20,30)">x</span>');
  });

  it('swaps foreground and background for reverse video and ends it with 27', () => {
    expect(sgrToHtml('\x1b[31;7mx\x1b[27my')).toBe(
      '<span style="color:#ffffff;background-color:#cd0000">x</span><span style="color:#cd0000">y</span>',
    );
  });
});

describe('captureTerminalCommand --from-file', () => {
  afterEach(() => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
    tempDirs = [];
  });

  it('writes the four evidence files for an ANSI fixture', async () => {
    const dir = tempDir();
    const fixture = join(dir, 'in.ans');
    writeFileSync(fixture, '\x1b[31mred text\x1b[0m\nplain < & line\n');
    const out = join(dir, 'out');

    const code = await captureTerminalCommand({ fromFile: fixture, out, cols: 80, rows: 24 });

    expect(code).toBe(0);
    expect(readdirSync(out).sort()).toEqual(EVIDENCE_FILES);
    expect(readFileSync(join(out, 'terminal.txt'), 'utf8')).not.toContain('\x1b');
    expect(readFileSync(join(out, 'terminal-ansi.txt'), 'utf8')).toContain('\x1b[31m');
    expect(readFileSync(join(out, 'terminal.html'), 'utf8')).toContain(
      '<span style="color:#cd0000">red text</span>',
    );
    expect(JSON.parse(readFileSync(join(out, 'metadata.json'), 'utf8'))).toMatchObject({
      cols: 80,
      rows: 24,
      source: 'fixture',
      ansi: true,
    });
  });

  it('masks secrets in every evidence file by default', async () => {
    const dir = tempDir();
    const fixture = join(dir, 'in.ans');
    writeFileSync(fixture, '\x1b[31mtoken sk-abcdefghijklmnop1234\x1b[0m\n');
    const out = join(dir, 'out');

    expect(await captureTerminalCommand({ fromFile: fixture, out })).toBe(0);

    for (const file of EVIDENCE_FILES) {
      expect(readFileSync(join(out, file), 'utf8'), file).not.toContain('abcdefghijklmnop1234');
    }
  });

  // Each row lists the secret values that must be absent from every evidence file. A Digest header has several secret parameters,
  // and each is checked on its own: a mask that keeps the username and masks only the response would otherwise pass.
  it.each([
    ['Bot', 'NTA1MjM4NTkz.mfa.AbCdEfGhIjKlMnOpQrSt', ['NTA1MjM4NTkz.mfa.AbCdEfGhIjKlMnOpQrSt']],
    ['Token', 'tokenValueZ9xQ7wE5rT3yU1', ['tokenValueZ9xQ7wE5rT3yU1']],
    ['Basic', 'dXNlcjpwYXNzd29yZDEyMzQ1', ['dXNlcjpwYXNzd29yZDEyMzQ1']],
    ['Bearer', 'bearerValueZ9xQ7wE5rT3yU1', ['bearerValueZ9xQ7wE5rT3yU1']],
    ['Digest', 'username="alice-Q7x", realm="r", nonce="n0ncE1", response="9f3c1a7e5b2d4f60a8c1e3b5d7f9a2c4"', ['alice-Q7x', 'n0ncE1', '9f3c1a7e5b2d4f60a8c1e3b5d7f9a2c4']],
  ])('masks the credential of an Authorization: %s header in every evidence file', async (scheme, credential, secrets) => {
    const dir = tempDir();
    const fixture = join(dir, 'in.ans');
    writeFileSync(fixture, `\x1b[33mAuthorization: ${scheme} ${credential}\x1b[0m\nAuthorization header is required for this call\n`);
    const out = join(dir, 'out');

    expect(await captureTerminalCommand({ fromFile: fixture, out })).toBe(0);

    for (const file of EVIDENCE_FILES) {
      for (const secret of secrets) expect(readFileSync(join(out, file), 'utf8'), file).not.toContain(secret);
    }
    // The control: a line that only names the header is not a credential and stays as it is.
    expect(readFileSync(join(out, 'terminal.txt'), 'utf8')).toContain('Authorization header is required for this call');
  });

  it('masks a short Bot value of an Authorization header written with =, in every evidence file', async () => {
    const dir = tempDir();
    const fixture = join(dir, 'in.ans');
    writeFileSync(fixture, 'headers.Authorization = "Bot abc123def456ghi"\nBot is the name of the service\n');
    const out = join(dir, 'out');

    expect(await captureTerminalCommand({ fromFile: fixture, out })).toBe(0);

    for (const file of EVIDENCE_FILES) {
      expect(readFileSync(join(out, file), 'utf8'), file).not.toContain('abc123def456ghi');
    }
    // The control: the word Bot in prose, with no header before it, is not a credential and stays as it is.
    expect(readFileSync(join(out, 'terminal.txt'), 'utf8')).toContain('Bot is the name of the service');
  });

  it('drops the charset escape ESC ( that tput sgr0 writes, from every evidence file', async () => {
    const dir = tempDir();
    const fixture = join(dir, 'in.ans');
    writeFileSync(fixture, '\x1b[31mred text\x1b[0m\x1b(B\x1b[m\nplain line\n');
    const out = join(dir, 'out');

    expect(await captureTerminalCommand({ fromFile: fixture, out })).toBe(0);

    for (const file of EVIDENCE_FILES) {
      expect(readFileSync(join(out, file), 'utf8'), file).not.toContain('(B');
    }
    expect(readFileSync(join(out, 'terminal.txt'), 'utf8')).not.toContain('\x1b');
    expect(readFileSync(join(out, 'terminal-ansi.txt'), 'utf8')).toContain('\x1b[31m');
  });

  it('masks a bare Bot token that has no Authorization word before it', async () => {
    const dir = tempDir();
    const fixture = join(dir, 'in.ans');
    writeFileSync(fixture, 'Bot NTA1MjM4NTkz.mfa.AbCdEfGhIjKlMnOpQrSt\n');
    const out = join(dir, 'out');

    expect(await captureTerminalCommand({ fromFile: fixture, out })).toBe(0);

    for (const file of EVIDENCE_FILES) {
      expect(readFileSync(join(out, file), 'utf8'), file).not.toContain('AbCdEfGhIjKlMnOpQrSt');
    }
  });

  it('masks a quoted Authorization header value in every evidence file', async () => {
    const dir = tempDir();
    const fixture = join(dir, 'in.ans');
    writeFileSync(fixture, 'Authorization: "Basic dXNlcjpwYXNz"\n');
    const out = join(dir, 'out');

    expect(await captureTerminalCommand({ fromFile: fixture, out })).toBe(0);

    for (const file of EVIDENCE_FILES) {
      expect(readFileSync(join(out, file), 'utf8'), file).not.toContain('dXNlcjpwYXNz');
    }
    expect(readFileSync(join(out, 'terminal.txt'), 'utf8')).toContain('Authorization: "Basic ***"');
  });

  it('masks a Telegram bot URL secret made of letters only in every evidence file', async () => {
    const dir = tempDir();
    const fixture = join(dir, 'in.ans');
    const secret = `AA${'b'.repeat(33)}`;
    writeFileSync(fixture, `https://api.telegram.org/bot123456789:${secret}/sendMessage\n`);
    const out = join(dir, 'out');

    expect(await captureTerminalCommand({ fromFile: fixture, out })).toBe(0);

    for (const file of EVIDENCE_FILES) {
      expect(readFileSync(join(out, file), 'utf8'), file).not.toContain(secret);
    }
  });

  it('drops an OSC hyperlink payload so a credential in its URL never reaches the evidence files', async () => {
    const dir = tempDir();
    const fixture = join(dir, 'in.ans');
    writeFileSync(
      fixture,
      '\x1b[31msee \x1b]8;;https://example.test/?api_key=sk-abcdefghijklmnop1234\x07link\x1b]8;;\x07 end\x1b[0m\n',
    );
    const out = join(dir, 'out');

    expect(await captureTerminalCommand({ fromFile: fixture, out })).toBe(0);

    for (const file of EVIDENCE_FILES) {
      expect(readFileSync(join(out, file), 'utf8'), file).not.toContain('abcdefghijklmnop1234');
    }
    const ansi = readFileSync(join(out, 'terminal-ansi.txt'), 'utf8');
    expect(ansi).toContain('\x1b[31m');
    expect(ansi).not.toContain('\x1b]');
  });

  it('masks a secret that an escape sequence splits, and writes no colour for that capture', async () => {
    const dir = tempDir();
    const fixture = join(dir, 'in.ans');
    writeFileSync(fixture, 'token sk-\x1b[1mabcdefghijklmnop1234\x1b[0m end\n');
    const out = join(dir, 'out');

    expect(await captureTerminalCommand({ fromFile: fixture, out })).toBe(0);

    for (const file of EVIDENCE_FILES) {
      expect(readFileSync(join(out, file), 'utf8'), file).not.toContain('abcdefghijklmnop1234');
    }
    expect(JSON.parse(readFileSync(join(out, 'metadata.json'), 'utf8'))).toMatchObject({ ansi: false });
  });

  it('masks a secret that a control character or a charset escape splits, in every evidence file', async () => {
    const dir = tempDir();
    const fixture = join(dir, 'in.ans');
    writeFileSync(fixture, 'token\x0f=\x1b(Babc123secret99\n');
    const out = join(dir, 'out');

    expect(await captureTerminalCommand({ fromFile: fixture, out })).toBe(0);

    for (const file of EVIDENCE_FILES) {
      expect(readFileSync(join(out, file), 'utf8'), file).not.toContain('abc123secret99');
    }
  });

  // The escape sequences split the text. The stripped text joins `Key` and the secret, which no rule masks; the text between the
  // sequences shows the whole secret, which the masking finds. No evidence file may keep it.
  it.each([['sk-123456789012'], ['ghp_1234567890abcd'], ['AKIAIOSFODNN7EXAMPLE']])(
    'masks the secret %s that only the text between escape sequences shows, in every evidence file',
    async (secret) => {
      const dir = tempDir();
      const fixture = join(dir, 'in.ans');
      writeFileSync(fixture, `\x1b[1;1HKey\x1b[1;10H${secret}\n`);
      const out = join(dir, 'out');

      expect(await captureTerminalCommand({ fromFile: fixture, out })).toBe(0);

      for (const file of EVIDENCE_FILES) {
        expect(readFileSync(join(out, file), 'utf8'), file).not.toContain(secret);
      }
    },
  );

  it('keeps the colour of a 30-character word that the masking leaves alone, and writes no masked escape for it', async () => {
    const dir = tempDir();
    const word = 'Ab3xQ9'.repeat(5); // 30 letters and digits: below the masking length in the plain text
    const fixture = join(dir, 'in.ans');
    writeFileSync(fixture, `\x1b[32m${word}\x1b[0m\n`);
    const out = join(dir, 'out');

    expect(await captureTerminalCommand({ fromFile: fixture, out })).toBe(0);

    const ansi = readFileSync(join(out, 'terminal-ansi.txt'), 'utf8');
    expect(ansi).not.toContain('[***');
    expect(ansi).toContain(`\x1b[32m${word}`);
    expect(readFileSync(join(out, 'terminal.txt'), 'utf8')).toContain(word);
  });

  it.skipIf(process.platform === 'win32')('replaces evidence symlinks instead of writing through them', async () => {
    const dir = tempDir();
    const fixture = join(dir, 'in.ans');
    writeFileSync(fixture, 'captured text\n');
    const out = join(dir, 'out');
    mkdirSync(out);
    const victim = join(dir, 'victim.txt');
    writeFileSync(victim, 'keep me');
    symlinkSync(victim, join(out, 'terminal.txt'));
    symlinkSync(victim, join(out, 'metadata.json'));

    expect(await captureTerminalCommand({ fromFile: fixture, out })).toBe(0);

    expect(readFileSync(victim, 'utf8')).toBe('keep me');
    for (const file of EVIDENCE_FILES) {
      expect(lstatSync(join(out, file)).isSymbolicLink(), file).toBe(false);
    }
    expect(readFileSync(join(out, 'terminal.txt'), 'utf8')).toBe('captured text\n');
  });

  it('writes the captured text unmasked with mask: false', async () => {
    const dir = tempDir();
    const fixture = join(dir, 'in.ans');
    writeFileSync(fixture, 'token sk-abcdefghijklmnop1234\n');
    const out = join(dir, 'out');

    expect(await captureTerminalCommand({ fromFile: fixture, out, mask: false })).toBe(0);

    expect(readFileSync(join(out, 'terminal.txt'), 'utf8')).toContain('abcdefghijklmnop1234');
  });

  it('fails with a usage error when neither --pane nor --from-file is given', async () => {
    expect(await captureTerminalCommand({ out: tempDir() })).toBe(2);
  });

  it('fails with a usage error when --pane and --from-file are both given', async () => {
    const dir = tempDir();
    expect(await captureTerminalCommand({ pane: '%1', fromFile: join(dir, 'in.ans'), out: dir })).toBe(2);
  });
});

describe.skipIf(process.platform === 'win32')('captureTerminalCommand --pane for tmux', () => {
  let savedPath: string | undefined;
  let savedCmux: string | undefined;

  beforeEach(() => {
    savedPath = process.env.PATH;
    savedCmux = process.env.CMUX_SURFACE_ID;
    delete process.env.CMUX_SURFACE_ID;
  });

  afterEach(() => {
    process.env.PATH = savedPath;
    if (savedCmux === undefined) delete process.env.CMUX_SURFACE_ID;
    else process.env.CMUX_SURFACE_ID = savedCmux;
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
    tempDirs = [];
  });

  it('joins the rows a wrapped line takes, so a secret longer than the pane width is masked whole', async () => {
    const secret = `sk-ant-api03-${'Ab3xQ9'.repeat(16)}`; // 109 characters: 80 on the first row, 29 on the second
    const dir = tempDir();
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'tmux'),
      [
        '#!/bin/sh',
        'case "$*" in',
        '  *display-message*) echo "80 24" ;;',
        // With -J the pane returns the wrapped line as one line; without it, the two rows the terminal shows.
        `  *-J*) echo "${secret}" ;;`,
        `  *) printf "%s\\n" "${secret.slice(0, 80)}" "${secret.slice(80)}" ;;`,
        'esac',
        '',
      ].join('\n'),
    );
    chmodSync(join(bin, 'tmux'), 0o755);
    process.env.PATH = `${bin}${process.platform === 'win32' ? ';' : ':'}${savedPath ?? ''}`;
    const out = join(dir, 'out');

    expect(await captureTerminalCommand({ pane: '%1', out })).toBe(0);

    for (const file of EVIDENCE_FILES) {
      const text = readFileSync(join(out, file), 'utf8');
      expect(text, file).not.toContain(secret.slice(80));
      expect(text, file).not.toContain(secret.slice(40, 90));
    }
  });

  it('masks a secret that appears only in the later ANSI snapshot', async () => {
    const dir = tempDir();
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'tmux'),
      [
        '#!/bin/sh',
        'case "$*" in',
        '  *display-message*) echo "80 24" ;;',
        '  *"-e -p -J"*) printf "api_key=\\033[31mcanary-value\\033[0m\\n" ;;',
        '  *"-p -J -t"*) echo "nothing here" ;;',
        'esac',
        '',
      ].join('\n'),
    );
    chmodSync(join(bin, 'tmux'), 0o755);
    process.env.PATH = `${bin}${process.platform === 'win32' ? ';' : ':'}${savedPath ?? ''}`;
    const out = join(dir, 'out');

    expect(await captureTerminalCommand({ pane: '%1', out })).toBe(0);

    for (const file of EVIDENCE_FILES) {
      expect(readFileSync(join(out, file), 'utf8'), file).not.toContain('canary-value');
    }
  });

  it('captures plain and ANSI text with two capture-pane calls', async () => {
    const dir = tempDir();
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const log = join(dir, 'calls.log');
    writeFileSync(
      join(bin, 'tmux'),
      [
        '#!/bin/sh',
        `echo "$@" >> "${log}"`,
        'case "$*" in',
        '  *display-message*) echo "80 24" ;;',
        '  *"-e -p -J"*) printf "\\033[31mred\\033[0m\\n" ;;',
        '  *"-p -J -t"*) echo "red" ;;',
        'esac',
        '',
      ].join('\n'),
    );
    chmodSync(join(bin, 'tmux'), 0o755);
    process.env.PATH = `${bin}${process.platform === 'win32' ? ';' : ':'}${savedPath ?? ''}`;
    const out = join(dir, 'out');

    const code = await captureTerminalCommand({ pane: '%1', out });

    expect(code).toBe(0);
    const captureCalls = readFileSync(log, 'utf8')
      .split('\n')
      .filter((line) => line.includes('capture-pane'));
    expect(captureCalls).toHaveLength(2);
    expect(readFileSync(join(out, 'terminal-ansi.txt'), 'utf8')).toContain('\x1b[31m');
    expect(JSON.parse(readFileSync(join(out, 'metadata.json'), 'utf8'))).toMatchObject({
      cols: 80,
      rows: 24,
      source: 'live',
      ansi: true,
    });
  });
});

describe('captureTerminalCommand --pane for herdr', () => {
  afterEach(() => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
    tempDirs = [];
  });

  it('writes plain text as the ANSI file and records ansi: false', async () => {
    const out = join(tempDir(), 'out');

    const code = await captureTerminalCommand({ pane: 'w2FQ:p16', out });

    expect(code).toBe(0);
    expect(vi.mocked(captureTeamPane)).toHaveBeenCalledWith('w2FQ:p16');
    expect(readFileSync(join(out, 'terminal-ansi.txt'), 'utf8')).toBe(
      readFileSync(join(out, 'terminal.txt'), 'utf8'),
    );
    expect(JSON.parse(readFileSync(join(out, 'metadata.json'), 'utf8'))).toMatchObject({
      cols: null,
      rows: null,
      source: 'live',
      ansi: false,
    });
  });

  it('fails when the pane returns no text', async () => {
    vi.mocked(captureTeamPane).mockResolvedValueOnce('');
    const out = join(tempDir(), 'out');

    expect(await captureTerminalCommand({ pane: 'w2FQ:p16', out })).toBe(1);
  });
});

// A colour or a cursor move inside a key, or between a key and the word before it, as the pane stream shows them. The `tails` of a row
// are the parts of its secrets that must not reach an evidence file.
const sgrSplit = (text: string, at: number) => `${text.slice(0, at)}\x1b[31m${text.slice(at)}\x1b[0m`;
const OPENAI_KEY = 'sk-abcdefghijklmnopqrstuvwxyz012345';
const GITHUB_TOKEN = 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const AWS_KEY = 'AKIAIOSFODNN7EXAMPLE';
const SECRET_CASES = [
  { name: 'sk- split after 2 characters', secret: OPENAI_KEY, stream: `Key ${sgrSplit(OPENAI_KEY, 5)}\n`, tails: [OPENAI_KEY.slice(5)] },
  { name: 'sk- split after 10 characters', secret: OPENAI_KEY, stream: `Key ${sgrSplit(OPENAI_KEY, 13)}\n`, tails: [OPENAI_KEY.slice(13)] },
  { name: 'sk- split after 20 characters', secret: OPENAI_KEY, stream: `Key ${sgrSplit(OPENAI_KEY, 23)}\n`, tails: [OPENAI_KEY.slice(23)] },
  { name: 'ghp_ split after 2 characters', secret: GITHUB_TOKEN, stream: `Key ${sgrSplit(GITHUB_TOKEN, 6)}\n`, tails: [GITHUB_TOKEN.slice(6)] },
  { name: 'ghp_ split after 10 characters', secret: GITHUB_TOKEN, stream: `Key ${sgrSplit(GITHUB_TOKEN, 14)}\n`, tails: [GITHUB_TOKEN.slice(14)] },
  { name: 'ghp_ split after 20 characters', secret: GITHUB_TOKEN, stream: `Key ${sgrSplit(GITHUB_TOKEN, 24)}\n`, tails: [GITHUB_TOKEN.slice(24)] },
  { name: 'AKIA split after 2 characters', secret: AWS_KEY, stream: `Key ${sgrSplit(AWS_KEY, 6)}\n`, tails: [AWS_KEY.slice(6)] },
  { name: 'AKIA split after 10 characters', secret: AWS_KEY, stream: `Key ${sgrSplit(AWS_KEY, 14)}\n`, tails: [AWS_KEY.slice(14)] },
  { name: 'sk- glued to the word before it by a cursor move', secret: OPENAI_KEY, stream: `token\x1b[1;7H${OPENAI_KEY}\n`, tails: [OPENAI_KEY] },
  { name: 'AKIA glued to the word before it by a cursor move', secret: AWS_KEY, stream: `prevword\x1b[1;9H${AWS_KEY}\n`, tails: [AWS_KEY] },
  {
    name: 'a cursor-glued sk- and a colour-split ghp_ in one output',
    secret: `${OPENAI_KEY} ${GITHUB_TOKEN}`,
    stream: `token\x1b[1;7H${OPENAI_KEY}\nuse ${sgrSplit(GITHUB_TOKEN, 14)}\n`,
    tails: [OPENAI_KEY, GITHUB_TOKEN.slice(14)],
  },
];

describe.skipIf(process.platform === 'win32')('captureTerminalCommand --run for the raw pane stream', () => {
  let savedPath: string | undefined;

  beforeEach(() => {
    savedPath = process.env.PATH;
  });

  afterEach(() => {
    process.env.PATH = savedPath;
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
    tempDirs = [];
  });

  // Runs `--run` on a fake pane that draws `streamText` and returns the evidence directory.
  const runPaneStream = async (streamText: string, secret: string): Promise<string> => {
    const dir = tempDir();
    const stream = join(dir, 'stream.ans');
    const pipeCommand = join(dir, 'pipe-command');
    writeFileSync(stream, streamText);
    // The ANSI snapshot shows the pane as the stream drew it; the plain snapshot shows the key whole.
    const ansiFile = join(dir, 'pane.ans');
    writeFileSync(ansiFile, streamText);
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    // A fake tmux: when the command is respawned, the pane's output is the stream, written through the pipe-pane command.
    writeFileSync(
      join(bin, 'tmux'),
      [
        '#!/bin/sh',
        'case "$*" in',
        '  *display-message*) echo "80 24" ;;',
        `  *"pipe-pane -o"*) for a do last="$a"; done; printf '%s' "$last" > '${pipeCommand}' ;;`,
        `  *respawn-pane*) cat '${stream}' | sh -c "$(cat '${pipeCommand}')" ;;`,
        `  *capture-pane*-e*) cat '${ansiFile}' ;;`,
        `  *capture-pane*) echo "Key         ${secret}" ;;`,
        'esac',
        '',
      ].join('\n'),
    );
    chmodSync(join(bin, 'tmux'), 0o755);
    process.env.PATH = `${bin}:${savedPath ?? ''}`;
    const out = join(dir, 'out');

    expect(await captureTerminalCommand({ run: 'unused', out, browser: false, dwellMs: 0 })).toBe(0);
    return out;
  };

  it.each(SECRET_CASES)(
    'masks a key that escape sequences split or move, in every evidence file: $name',
    async ({ secret, stream, tails }) => {
      const out = await runPaneStream(stream, secret);
      for (const file of [...EVIDENCE_FILES, 'terminal-raw.ansi']) {
        for (const tail of tails) expect(readFileSync(join(out, file), 'utf8'), `${file}: ${tail}`).not.toContain(tail);
      }
    },
  );

  it('keeps the text around a quoted JSON value that is cut at the line end, when another key is split by a colour', async () => {
    // The JSON value of `password` is cut and closed with an escaped quote, so the mask ends in `***\"`.
    const stream = `{"input":"{\\"password\\": \\"correct horse\n` + `Key ${sgrSplit(GITHUB_TOKEN, 14)}\n` + 'done\n';
    const out = await runPaneStream(stream, GITHUB_TOKEN);

    const text = readFileSync(join(out, 'terminal.txt'), 'utf8');
    expect(text).toContain('done');
    expect(text).not.toContain('correct horse');
    expect(text).not.toContain(GITHUB_TOKEN.slice(14));
  });
});
