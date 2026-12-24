/**
 * Tests of scripts/lib/bash-segments.mjs: the split of a Bash command into simple commands that the role guards read.
 */
import { describe, expect, it } from 'vitest';
import { splitSimpleCommands } from '../../scripts/lib/bash-segments.mjs';
import { denyBashCommand, rewriteBashCommand } from '../../scripts/lib/bash-intercept.mjs';

const words = (command: string) => {
  const result = splitSimpleCommands(command);
  if (!result.ok) throw new Error(`refused: ${result.reason}`);
  return result.segments.map((s: { words: string[] }) => s.words);
};

describe('splitSimpleCommands', () => {
  it('splits on pipelines and lists, keeping the operator before each segment', () => {
    const result = splitSimpleCommands('ls -la | grep x && pwd');
    expect(result.ok).toBe(true);
    expect(result.segments.map((s: { words: string[] }) => s.words)).toEqual([['ls', '-la'], ['grep', 'x'], ['pwd']]);
    expect(result.segments.map((s: { operatorBefore: string | null }) => s.operatorBefore)).toEqual([null, '|', '&&']);
  });

  it('keeps & and |& as the operators before the segment they join', () => {
    const background = splitSimpleCommands('a & b');
    expect(background.segments.map((s: { operatorBefore: string | null }) => s.operatorBefore)).toEqual([null, '&']);
    const piped = splitSimpleCommands('a |& b');
    expect(piped.segments.map((s: { operatorBefore: string | null }) => s.operatorBefore)).toEqual([null, '|&']);
  });

  it('refuses a command substitution in a word', () => {
    expect(splitSimpleCommands('echo $(rm x)')).toMatchObject({ ok: false });
  });

  it('refuses a here-document unless it is read as the input of a command', () => {
    expect(splitSimpleCommands('cat <<EOF')).toMatchObject({ ok: false });
    expect(splitSimpleCommands('cat <<EOF\nx\nEOF', { heredocStdin: true })).toMatchObject({ ok: true });
  });

  it('refuses a subshell', () => {
    expect(splitSimpleCommands('(cd x; ls)')).toMatchObject({ ok: false });
  });

  it('returns a clobbering redirection with its operator as written', () => {
    const result = splitSimpleCommands('ls >| out');
    expect(result.ok).toBe(true);
    expect(result.segments[0].redirects).toEqual([{ operator: '>|', fd: null, target: 'out' }]);
  });

  it('returns the file descriptor of a duplicating redirection', () => {
    const result = splitSimpleCommands('npm test 2>&1');
    expect(result.segments[0].redirects).toEqual([{ operator: '>&', fd: '2', target: '1' }]);
    expect(words('npm test 2>&1')).toEqual([['npm', 'test']]);
  });

  it('keeps leading NAME=value words apart from the command words', () => {
    const result = splitSimpleCommands('FOO=1 BAR=x ls -la');
    expect(result.segments[0].assignments).toEqual(['FOO=1', 'BAR=x']);
    expect(result.segments[0].words).toEqual(['ls', '-la']);
  });

  it('refuses backticks, process substitution, newlines, case terminators and empty commands', () => {
    expect(splitSimpleCommands('echo `rm x`')).toMatchObject({ ok: false });
    expect(splitSimpleCommands('cat <(ls)')).toMatchObject({ ok: false });
    expect(splitSimpleCommands('ls\nrm x')).toMatchObject({ ok: false });
    expect(splitSimpleCommands('case x in a) ls;; esac')).toMatchObject({ ok: false });
    expect(splitSimpleCommands('ls &&')).toMatchObject({ ok: false });
    expect(splitSimpleCommands('   ')).toMatchObject({ ok: false });
  });

  it('ends a simple command at a line break outside quotes when newlineSeparates is set, skipping empty lines', () => {
    expect(splitSimpleCommands('ls\nrm x')).toMatchObject({ ok: false });
    const result = splitSimpleCommands('ls\n\n  \nrm x', { newlineSeparates: true });
    expect(result.ok).toBe(true);
    expect(result.segments.map((s: { words: string[] }) => s.words)).toEqual([['ls'], ['rm', 'x']]);
    expect(result.segments.map((s: { operatorBefore: string | null }) => s.operatorBefore)).toEqual([null, ';']);
  });

  it('lets a line break follow && or | and keeps that operator before the next command', () => {
    const result = splitSimpleCommands('a &&\n\nb |\nc\n', { newlineSeparates: true });
    expect(result.ok).toBe(true);
    expect(result.segments.map((s: { words: string[] }) => s.words)).toEqual([['a'], ['b'], ['c']]);
    expect(result.segments.map((s: { operatorBefore: string | null }) => s.operatorBefore)).toEqual([null, '&&', '|']);
    expect(splitSimpleCommands('ls &&\n', { newlineSeparates: true })).toMatchObject({ ok: false });
  });

  it('refuses control constructs and an expansion in the command word', () => {
    expect(splitSimpleCommands('for f in a; do ls $f; done')).toMatchObject({ ok: false });
    expect(splitSimpleCommands('if true; then ls; fi')).toMatchObject({ ok: false });
    expect(splitSimpleCommands('$CMD x')).toMatchObject({ ok: false });
    expect(splitSimpleCommands('"$CMD" x')).toMatchObject({ ok: false });
  });

  it('reads the escapes of a $\'...\' word, and refuses one whose escapes do not decode', () => {
    expect(words("find . $'-\\x64elete'")).toEqual([['find', '.', '-delete']]);
    expect(splitSimpleCommands("cat $'\\q'")).toMatchObject({ ok: false, reason: 'ANSI-C word that does not decode' });
    expect(splitSimpleCommands("echo x > $'a\\0b'")).toMatchObject({ ok: false });
  });

  it('accepts a trailing semicolon and refuses a tokenizer error', () => {
    expect(words('ls;')).toEqual([['ls']]);
    expect(splitSimpleCommands("echo 'unterminated")).toMatchObject({ ok: false });
  });
});

describe('bash intercept on the split of a $\'...\' word', () => {
  it('matches a word on its decoded value', () => {
    expect(denyBashCommand("$'\\x63at' f.txt", new Set(['cat']))).toMatchObject({ reason: expect.stringContaining('Read tool for f.txt') });
    expect(denyBashCommand("find . $'-\\x6eame' '*.ts'", new Set(['search']))).toMatchObject({ reason: expect.stringContaining('Glob tool') });
  });

  it('leaves a text with a word that does not decode alone', () => {
    expect(denyBashCommand("cat $'f\\to'", new Set(['cat']))).toBeNull();
    expect(denyBashCommand("grep -r $'a\\tb' .", new Set(['search']))).toBeNull();
    expect(rewriteBashCommand("producer $'x\\ty' | tail -5", new Set(['tail-strip']))).toBeNull();
  });
});
