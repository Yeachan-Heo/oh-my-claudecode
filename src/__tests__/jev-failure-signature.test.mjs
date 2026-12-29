/**
 * Tests for scripts/lib/jev-failure-signature.mjs: the masked error signature (line numbers,
 * times, temp paths and hex do not change it; different errors differ; cut to 200), the series
 * key (tool, signature) and its path-keyed variant for mutating commands, and the nudge/final
 * threshold overrides.
 */

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_FINAL_THRESHOLD,
  DEFAULT_NUDGE_THRESHOLD,
  SIGNATURE_MAX,
  errorSeriesKey,
  failureSignature,
  finalThreshold,
  hashSignature,
  mutatedFilePath,
  nudgeThreshold,
} from '../../scripts/lib/jev-failure-signature.mjs';

describe('failureSignature', () => {
  it('masks line numbers, times, temp paths and hex so one loop keeps one signature', () => {
    // line numbers (numbers masked to #)
    expect(failureSignature('Error: boom at /p/app.ts:42:15')).toBe(failureSignature('Error: boom at /p/app.ts:99:22'));
    // times and dates
    expect(failureSignature('request failed after 1723 ms')).toBe(failureSignature('request failed after 2048 ms'));
    expect(failureSignature('at 2026-11-14 10:31:22.123 the build broke')).toBe(failureSignature('at 2026-11-14 10:31:59.999 the build broke'));
    // temp paths
    expect(failureSignature("Error: ENOENT: no such file or directory, open '/tmp/aaa/x.json'"))
      .toBe(failureSignature("Error: ENOENT: no such file or directory, open '/tmp/bbb/x.json'"));
    expect(failureSignature("open '/tmp/file1.txt' failed")).toBe(failureSignature("open '/tmp/file2.txt' failed"));
    // long hex (hash, message id)
    expect(failureSignature('got reply 4f3d2c1b0a9f8e7d for task')).toBe(failureSignature('got reply 0a1b2c3d4e5f6071 for task'));
    // different errors, different signatures
    expect(failureSignature('Error: ENOENT: no such file or directory')).not.toBe(failureSignature('Error: EACCES: permission denied'));
    expect(failureSignature('Error: ENOENT')).not.toBe(failureSignature('Warning: deprecation'));
    // first line only
    expect(failureSignature('first line\n--\nbacktrace xyz')).toBe(failureSignature('first line\n--\nbacktrace abc'));
    expect(failureSignature('\n\n  second is not the first \nend')).toBe(failureSignature('second is not the first'));
  });

  it('keeps the output line after a Bash `Exit code N` first line and the exit code itself', () => {
    // Claude Code sends a failed Bash call as `Exit code N` followed by its output.
    expect(failureSignature('Exit code 1\nnpm ERR! test failed')).not.toBe(failureSignature('Exit code 1\nerror TS2304: x'));
    expect(failureSignature('Exit code 1\nFAIL src/a.test.ts:42')).toBe(failureSignature('Exit code 1\nFAIL src/a.test.ts:99'));
    expect(failureSignature('Exit code 1')).not.toBe(failureSignature('Exit code 2'));
    expect(failureSignature('Exit code 127')).toBe('Exit code 127');
    expect(failureSignature('Exit code 1\n3 tests failed')).toBe('Exit code 1 # tests failed');
    // The wrapped `Error: Exit code N` spelling keeps its code, output line and command key.
    expect(failureSignature('Error: Exit code 1\nnpm ERR! test failed')).toBe('Exit code 1 npm ERR! test failed');
    expect(failureSignature('Error: Exit code 2')).toBe('Exit code 2');
    const wrapped = errorSeriesKey('Bash', { command: 'npm test' }, 'Error: Exit code 1\nnpm ERR! test failed');
    expect(wrapped.signature).toBe('Exit code 1 npm ERR! test failed');
    expect(wrapped.key).toMatch(/^[0-9a-f]{16}$/);
    expect(wrapped.key).not.toBe(errorSeriesKey('Bash', { command: 'npm run lint' }, 'Error: Exit code 1\nnpm ERR! test failed').key);
  });

  it('cuts the signature to SIGNATURE_MAX characters deterministically', () => {
    const long = `Error: ${'x'.repeat(400)}`;
    expect(failureSignature(long).length).toBe(SIGNATURE_MAX);
    expect(failureSignature(long)).toBe(`Error: ${'x'.repeat(SIGNATURE_MAX - 'Error: '.length)}`);
  });

  it('handles empty and null errors', () => {
    expect(failureSignature('')).toBe('');
    expect(failureSignature(null)).toBe('');
  });
});

describe('thresholds', () => {
  it('keeps the documented defaults 3 and 4', () => {
    expect(DEFAULT_NUDGE_THRESHOLD).toBe(3);
    expect(DEFAULT_FINAL_THRESHOLD).toBe(4);
    expect(nudgeThreshold({})).toBe(3);
    expect(finalThreshold({})).toBe(4);
  });

  it('honors environment overrides and falls back on invalid values', () => {
    expect(nudgeThreshold({ OMC_JEV_FAILURE_SERIES_NUDGE: '5' })).toBe(5);
    expect(finalThreshold({ OMC_JEV_FAILURE_SERIES_FINAL: '6' })).toBe(6);
    expect(nudgeThreshold({ OMC_JEV_FAILURE_SERIES_NUDGE: 'x' })).toBe(3);
  });
});

describe('finalThreshold fallback', () => {
  it('falls back to the default on invalid values', () => {
    expect(finalThreshold({ OMC_JEV_FAILURE_SERIES_FINAL: '-2' })).toBe(4);
    expect(finalThreshold({ OMC_JEV_FAILURE_SERIES_FINAL: '0' })).toBe(4);
    expect(finalThreshold({ OMC_JEV_FAILURE_SERIES_FINAL: undefined })).toBe(4);
  });
});

// The series key is one fixed-length hash of the parts (94dca06522, #6188: the key stays 16 hex characters whatever the tool name, command
// or path). These tests check that shape; the parts are checked through the keys they tell apart.
describe('errorSeriesKey', () => {
  it('keys plain errors by (tool, signature)', () => {
    const a = errorSeriesKey('Bash', { command: 'grep x .' }, 'Error: ENOENT: no such file or directory');
    const b = errorSeriesKey('Bash', { command: 'grep y .' }, 'Error: EACCES: permission denied');
    expect(a.key).not.toBe(b.key);
    expect(a.key).toBe(errorSeriesKey('Bash', { command: 'grep z .' }, 'Error: ENOENT: no such file or directory').key);
    expect(a.key).not.toBe(errorSeriesKey('Read', { file_path: 'a' }, 'Error: ENOENT').key);
    expect(a.key).toMatch(/^[0-9a-f]{16}$/);
    expect(a.path).toBeNull();
    expect(a.pathHash).toBeNull();
  });

  it('keys Exit code failures of a shell command by the command, so unrelated commands do not share a series', () => {
    const grep = errorSeriesKey('Bash', { command: 'grep foo x' }, 'Exit code 1');
    const diff = errorSeriesKey('Bash', { command: 'git diff --exit-code' }, 'Exit code 1');
    expect(grep.key).not.toBe(diff.key);
    expect(grep.key).toMatch(/^[0-9a-f]{16}$/);
    expect(grep.key).toBe(errorSeriesKey('Bash', { command: 'grep foo x' }, 'Exit code 1').key); // same command, same series
    // Different output after the exit code: different series, whatever the command.
    const npm = errorSeriesKey('Bash', { command: 'npm test' }, 'Exit code 1\nnpm ERR! test failed');
    const tsc = errorSeriesKey('Bash', { command: 'tsc' }, 'Exit code 1\nerror TS2304: x');
    expect(npm.key).not.toBe(tsc.key);
    expect(npm.key).toMatch(/^[0-9a-f]{16}$/);
    // Same command and error with other line numbers: one series.
    expect(errorSeriesKey('Bash', { command: 'tsc' }, 'Exit code 1\nerror TS2304: x at a.ts:4').key)
      .toBe(errorSeriesKey('Bash', { command: 'tsc' }, 'Exit code 1\nerror TS2304: x at a.ts:9').key);
  });

  it('keys commands behind a shared prefix apart (cd, env assignments, wrappers, bash -c)', () => {
    const exit = (command) => errorSeriesKey('Bash', { command }, 'Exit code 1').key;
    const cdGrep = exit('cd /repo && grep -q foo x');
    const cdTest = exit('cd /repo && test -f y');
    const cdDiff = exit('cd /repo && git diff --exit-code');
    expect(new Set([cdGrep, cdTest, cdDiff]).size).toBe(3);
    expect(exit('VAR=1 grep foo x')).not.toBe(exit('VAR=1 test -f y'));
    expect(exit('python -m pytest tests/a')).not.toBe(exit('python -m mypy src'));
    expect(exit("bash -c 'npm test'")).not.toBe(exit("bash -c 'npm run lint'"));
    expect(exit('sudo apt update')).not.toBe(exit('sudo systemctl restart x'));
    // Whitespace does not split a command.
    expect(exit('cd /repo   &&  grep -q foo x')).toBe(cdGrep);
    // The same command with the same bare exit code is still one series.
    expect(exit('cd /repo && grep -q foo x')).toBe(cdGrep);
  });

  it('keeps whitespace inside quoted and escaped shell arguments distinct', () => {
    const exit = (command) => errorSeriesKey('Bash', { command }, 'Exit code 1').key;
    expect(exit("grep -F 'foo  bar' file")).not.toBe(exit("grep -F 'foo bar' file"));
    expect(exit('grep -F "foo  bar" file')).not.toBe(exit('grep -F "foo bar" file'));
    expect(exit('echo a\\ b')).not.toBe(exit('echo a b'));
    // Whitespace outside quotes is still collapsed, so formatting does not split a series.
    expect(exit("grep   -F  'foo  bar'   file")).toBe(exit("grep -F 'foo  bar' file"));
    // A command substitution inside double quotes parses its own quoting.
    expect(exit('echo "$(grep -F "foo  bar" file)"')).not.toBe(exit('echo "$(grep -F "foo bar" file)"'));
    // Trailing whitespace before the closing parenthesis of a substitution is insignificant.
    expect(exit('test -f "$(pwd )"/missing')).toBe(exit('test -f "$(pwd)"/missing'));
    expect(exit('test -f "$(pwd\t)"/missing')).toBe(exit('test -f "$(pwd)"/missing'));
  });

  it('preserves quoted data when a shell quote is unterminated', () => {
    const exit = (command) => errorSeriesKey('Bash', { command }, 'Exit code 1').key;
    expect(exit("echo 'foo  bar")).not.toBe(exit("echo 'foo bar"));
    expect(exit('echo "foo  bar')).not.toBe(exit('echo "foo bar'));
    // Terminal newlines and backslash escapes inside the unclosed quote stay significant.
    expect(exit("echo 'foo\n")).not.toBe(exit("echo 'foo"));
    expect(exit('echo "foo\n')).not.toBe(exit('echo "foo'));
    expect(exit('echo "foo \\" bar')).not.toBe(exit('echo "foo \\"  bar'));
  });

  it('distinguishes case-arm delimiters from substitution closers', () => {
    const exit = (command) => errorSeriesKey('Bash', { command }, 'Exit code 1').key;
    expect(exit('test -f "$(case x in x) pwd ;; esac)"/missing'))
      .toBe(exit('test -f "$(case x in x)   pwd ;; esac)"/missing'));
    expect(exit('test -f "$(case x in x) pwd ;; esac)"/missing'))
      .not.toBe(exit('test -f "$(case x in y) pwd ;; esac)"/missing'));
  });

  it('handles optional case-pattern parentheses and fall-through arms', () => {
    const exit = (command) => errorSeriesKey('Bash', { command }, 'Exit code 1').key;
    const fallthrough = `test -f "$(case x in (x) echo 'a  b' ;& y) pwd ;;& z) true ;; esac)"/missing`;
    expect(exit(fallthrough))
      .toBe(exit(`test -f "$(case x in (x)   echo 'a  b' ;&   y) pwd ;;& z) true ;; esac)"/missing`));
    // Quoted data in a fall-through arm stays significant.
    expect(exit(fallthrough))
      .not.toBe(exit(`test -f "$(case x in (x) echo 'a b' ;& y) pwd ;;& z) true ;; esac)"/missing`));
    // Case keywords used as the subject or a pattern are not new case frames.
    expect(exit('test -f "$(case case in case) pwd ;; esac)"/missing'))
      .toBe(exit('test -f "$(case case in case)   pwd ;; esac)"/missing'));
  });

  it('preserves spaces inside extended-glob pattern groups', () => {
    const exit = (command) => errorSeriesKey('Bash', { command }, 'Exit code 1').key;
    const glob = "[[ 'a  b' == @(a  b) ]] && echo yes || false";
    expect(exit(glob)).not.toBe(exit(glob.replace('@(a  b)', '@(a b)')));
    expect(exit(glob)).toBe(exit(glob.replace('== @', '==   @')));
    // Array-assignment groups normalize shell separators but keep quoted values.
    const array = 'a=(/__omc_missing__); test -f "${a[0]}"';
    expect(exit(array)).toBe(exit('a=( /__omc_missing__ ); test -f "${a[0]}"'));
    expect(exit('a=(x  y)')).toBe(exit('a=(x y)'));
    expect(exit('a=("a  b")')).not.toBe(exit('a=("a b")'));
    const arrayGlob = 'a=(/__omc_missing__/@(a  b)); test -f "${a[0]}"'; 
    expect(exit(arrayGlob)).not.toBe(exit(arrayGlob.replace('@(a  b)', '@(a b)')));
    expect(exit(arrayGlob)).toBe(exit(arrayGlob.replace('a=(/', 'a=( /')));
    const nestedArrayGlob = 'a=(@(a  b|@(c  d))); test -f /__omc_missing__';
    expect(exit(nestedArrayGlob)).not.toBe(exit(nestedArrayGlob.replace('a  b', 'a b')));
    expect(exit(nestedArrayGlob)).toBe(exit(nestedArrayGlob.replace('test -f', 'test  -f')));
    const escapedArrayGlob = 'a=(@(a\\)  b)); test -f /__omc_missing__';
    expect(exit(escapedArrayGlob)).not.toBe(exit(escapedArrayGlob.replace('a\\)  b', 'a\\) b')));
    expect(exit(escapedArrayGlob)).toBe(exit(escapedArrayGlob.replace('test -f', 'test  -f')));
    const quotedParenGlob = 'a=(@(")")); test -f /__omc_missing__';
    expect(exit(quotedParenGlob)).toBe(exit(quotedParenGlob.replace('test -f', 'test  -f')));
    const singleQuotedParenGlob = "a=(@(')  x')); test -f /__omc_missing__";
    expect(exit(singleQuotedParenGlob)).not.toBe(exit(singleQuotedParenGlob.replace(')  x', ') x')));
    expect(exit(singleQuotedParenGlob)).toBe(exit(singleQuotedParenGlob.replace('test -f', 'test  -f')));
    const doubleQuotedEscapedGlob = String.raw`a=(@(")\"  x")); test -f /__omc_missing__`;
    expect(exit(doubleQuotedEscapedGlob)).not.toBe(exit(doubleQuotedEscapedGlob.replace('  x', ' x')));
    expect(exit(doubleQuotedEscapedGlob)).toBe(exit(doubleQuotedEscapedGlob.replace('test -f', 'test  -f')));
    const doubleQuotedBackslashGlob = String.raw`a=(@("x)  \\")); test -f /__omc_missing__`;
    expect(exit(doubleQuotedBackslashGlob)).not.toBe(exit(doubleQuotedBackslashGlob.replace('x)  ', 'x) ')));
    expect(exit(doubleQuotedBackslashGlob)).toBe(exit(doubleQuotedBackslashGlob.replace('test -f', 'test  -f')));
    const ansiArrayGlob = String.raw`a=(@($'can\'t)  x')); test -f /__omc_missing__`;
    expect(exit(ansiArrayGlob)).not.toBe(exit(ansiArrayGlob.replace(')  x', ') x')));
    expect(exit(ansiArrayGlob)).toBe(exit(ansiArrayGlob.replace('test -f', 'test  -f')));
    const escapedBackslashArrayGlob = 'a=(\\\\@(a  b)); test -f /__omc_missing__';
    expect(exit(escapedBackslashArrayGlob)).not.toBe(exit(escapedBackslashArrayGlob.replace('a  b', 'a b')));
    expect(exit(escapedBackslashArrayGlob)).toBe(exit(escapedBackslashArrayGlob.replace('test -f', 'test  -f')));
    const escapedAtArrayGlob = 'a=(\\@(a  b)); test -f /__omc_missing__';
    expect(exit(escapedAtArrayGlob)).toBe(exit(escapedAtArrayGlob.replace('test -f', 'test  -f')));
    const joinedArrayGlob = 'a=(/__omc_missing__/@\\' + '\n' + '(a  b)); test -f "${a[0]}"';
    expect(exit(joinedArrayGlob)).not.toBe(exit(joinedArrayGlob.replace('a  b', 'a b')));
    expect(exit(joinedArrayGlob)).toBe(exit(joinedArrayGlob.replace('; test -f', ';   test   -f')));
    const globSubstQuote = 'a=(@("$(printf ")  abc")")); test -f "${a[0]}"';
    expect(exit(globSubstQuote)).not.toBe(exit(globSubstQuote.replace(')  abc', ') abc')));
    expect(exit(globSubstQuote)).toBe(exit(globSubstQuote.replace('; test -f', ';   test   -f')));
    const bs = '\\';
    const globTail = '; test -f "${a[0]}"';
    const globWrap = (child) => 'a=(@("$(' + child + ')"))' + globTail;
    const globCaseSubst = globWrap('case x in x) printf ")  abc" ;; esac');
    expect(exit(globCaseSubst)).not.toBe(exit(globCaseSubst.replace(')  abc', ') abc')));
    expect(exit(globCaseSubst)).toBe(exit(globCaseSubst.replace('; test -f', ';   test   -f')));
    const globCaseParens = globWrap('case x in (x|y) printf ")  abc" ;; esac');
    expect(exit(globCaseParens)).not.toBe(exit(globCaseParens.replace(')  abc', ') abc')));
    expect(exit(globCaseParens)).toBe(exit(globCaseParens.replace('; test -f', ';   test   -f')));
    const globChildParens = globWrap(" (printf '%s' 'a  b') ");
    expect(exit(globChildParens)).not.toBe(exit(globChildParens.replace("'a  b'", "'a b'")));
    expect(exit(globChildParens)).toBe(exit(globChildParens.replace('; test -f', ';   test   -f')));
    const globChildSingle = globWrap("printf '%s' 'a  b'");
    expect(exit(globChildSingle)).not.toBe(exit(globChildSingle.replace("'a  b'", "'a b'")));
    expect(exit(globChildSingle)).toBe(exit(globChildSingle.replace('; test -f', ';   test   -f')));
    const globChildAnsi = globWrap(String.raw`printf '%s' $'a\'t  b'`);
    expect(exit(globChildAnsi)).not.toBe(exit(globChildAnsi.replace('  b', ' b')));
    expect(exit(globChildAnsi)).toBe(exit(globChildAnsi.replace('; test -f', ';   test   -f')));
    const globChildEscDouble = globWrap(String.raw`printf '%s' "a\"  q"`);
    expect(exit(globChildEscDouble)).not.toBe(exit(globChildEscDouble.replace('  q', ' q')));
    expect(exit(globChildEscDouble)).toBe(exit(globChildEscDouble.replace('; test -f', ';   test   -f')));
    const globChildEscape = globWrap(String.raw`printf '%s' a\ b`);
    expect(exit(globChildEscape)).not.toBe(exit(globChildEscape.replace('a\\ b', 'a\\  b')));
    expect(exit(globChildEscape)).toBe(exit(globChildEscape.replace('; test -f', ';   test   -f')));
    const globChildNested = globWrap(String.raw`printf '%s' "$(printf 'a  b')"`);
    expect(exit(globChildNested)).not.toBe(exit(globChildNested.replace("'a  b'", "'a b'")));
    expect(exit(globChildNested)).toBe(exit(globChildNested.replace('; test -f', ';   test   -f')));
    const globChildBrace = globWrap("printf '%s' \"${undefined:-a  b}\"");
    expect(exit(globChildBrace)).not.toBe(exit(globChildBrace.replace('a  b', 'a b')));
    expect(exit(globChildBrace)).toBe(exit(globChildBrace.replace('; test -f', ';   test   -f')));
    const globChildNestedBrace = globWrap("printf '%s' \"${undefined:-${other:-a  b}}\"");
    expect(exit(globChildNestedBrace)).not.toBe(exit(globChildNestedBrace.replace('a  b', 'a b')));
    expect(exit(globChildNestedBrace)).toBe(exit(globChildNestedBrace.replace('; test -f', ';   test   -f')));
    const globHeredocChild = "cat <<'EOF'\na" + bs + "\nb\nEOF\n";
    const globHeredocJoined = "cat <<'EOF'\nab\nEOF\n";
    expect(exit(globWrap(globHeredocChild))).not.toBe(exit(globWrap(globHeredocJoined)));
    const globBacktickChild = 'a=(@("`printf ")  abc"`")); test -f "${a[0]}"';
    expect(exit(globBacktickChild)).not.toBe(exit(globBacktickChild.replace(')  abc', ') abc')));
    expect(exit(globBacktickChild)).toBe(exit(globBacktickChild.replace('; test -f', ';   test   -f')));
    const globChildBlank = globWrap('printf abc');
    expect(exit(globChildBlank)).toBe(exit(globWrap('printf  abc')));
    const globCommentChild = globWrap("printf abc # don't\n");
    expect(exit(globCommentChild)).toBe(exit(globCommentChild.replace('; test -f', ';   test   -f')));
    const globContinuation = 'a=(@(a' + bs + '\n' + 'b)); test -f /__omc_missing__';
    expect(exit(globContinuation)).toBe(exit('a=(@(ab)); test -f /__omc_missing__'));
    const globSingleContinuation = "a=(@('a" + bs + "\nb')); test -f /__omc_missing__";
    expect(exit(globSingleContinuation)).not.toBe(exit("a=(@('ab')); test -f /__omc_missing__"));
    const globDirectBrace = 'a=(@("' + '${undefined:-a  b}' + '"))' + globTail;
    expect(exit(globDirectBrace)).not.toBe(exit(globDirectBrace.replace('a  b', 'a b')));
    expect(exit(globDirectBrace)).toBe(exit(globDirectBrace.replace('; test -f', ';   test   -f')));
    const globEscapedHash = globWrap(String.raw`printf '%s' a\ #one`);
    expect(exit(globEscapedHash)).not.toBe(exit(globEscapedHash.replace('a\\ #one', 'a\\ #two')));
    const globBacktickComment = 'a=(@("`printf abc # comment`")); test -f "${a[0]}"';
    expect(exit(globBacktickComment)).toBe(exit(globBacktickComment.replace('; test -f', ';   test   -f')));
    const globBacktickEscapedDollar = 'a=(@("`printf %s "\\$(printf \'a  b\')"`")); test -f "${a[0]}"';
    expect(exit(globBacktickEscapedDollar)).not.toBe(exit(globBacktickEscapedDollar.replace('a  b', 'a b')));
    expect(exit(globBacktickEscapedDollar)).toBe(exit(globBacktickEscapedDollar.replace('; test -f', ';   test   -f')));
    const globSemicolonComment = 'echo banner; ' + globWrap("printf abc;# don't\n") + '; false';
    expect(exit(globSemicolonComment)).toBe(exit(globSemicolonComment.replace('test -f', 'test  -f')));
    const commentSlash = '\\';
    const commentTick = '`';
    const globEmbeddedBacktickComment = 'a=(@("' + commentTick + 'printf abc # comment ' + commentSlash + commentTick + ' still ' + commentSlash + commentSlash + commentTick + '")); test -f "${a[0]}"';
    expect(exit(globEmbeddedBacktickComment)).not.toBe(exit(globEmbeddedBacktickComment.replace('test -f', 'test -g')));
    expect(exit(globEmbeddedBacktickComment)).toBe(exit(globEmbeddedBacktickComment.replace('; test -f', ';   test   -f')));
    const globCrHash = globWrap("printf %s a\r#one");
    expect(exit(globCrHash)).not.toBe(exit(globCrHash.replace('a\r#one', 'a\r#two')));
    const globChildDollar = globWrap('printf %s $value');
    expect(exit(globChildDollar)).not.toBe(exit(globChildDollar.replace('$value', '$other')));
    expect(exit(globChildDollar)).toBe(exit(globChildDollar.replace('; test -f', ';   test   -f')));
    const globChildDoubleDollar = globWrap('printf %s "$value"');
    expect(exit(globChildDoubleDollar)).not.toBe(exit(globChildDoubleDollar.replace('$value', '$other')));
    expect(exit(globChildDoubleDollar)).toBe(exit(globChildDoubleDollar.replace('; test -f', ';   test   -f')));
    const globChildLiteralDollar = globWrap('printf %s "$"');
    expect(exit(globChildLiteralDollar)).toBe(exit(globChildLiteralDollar.replace('; test -f', ';   test   -f')));
    const globParamChild = 'unset v; echo banner; a=(@("' + '${v:-$(printf /__omc_review_missing__/abc)}' + '"))' + globTail;
    expect(exit(globParamChild)).toBe(exit(globParamChild.replace('printf /', 'printf  /')));
    expect(exit(globParamChild)).not.toBe(exit(globParamChild.replace('v:-$(', 'v:-x$(')));
    const globParamBacktick = 'unset v; echo banner; a=(@("' + '${v:-' + commentTick + "printf '%s' 'a  b'" + commentTick + '}' + '"))' + globTail;
    expect(exit(globParamBacktick)).toBe(exit(globParamBacktick.replace("printf '%s'", "printf   '%s'")));
    expect(exit(globParamBacktick)).not.toBe(exit(globParamBacktick.replace("'a  b'", "'a b'")));
    expect(exit(globParamBacktick)).toBe(exit(globParamBacktick.replace('test -f', 'test  -f')));
    const globParamDoubleBacktick = 'unset v; echo banner; a=(@("' + '${v:-"' + commentTick + "printf '%s' 'a  b'" + commentTick + '"}' + '"))' + globTail;
    expect(exit(globParamDoubleBacktick)).toBe(exit(globParamDoubleBacktick.replace("printf '%s'", "printf   '%s'")));
    expect(exit(globParamDoubleBacktick)).not.toBe(exit(globParamDoubleBacktick.replace("'a  b'", "'a b'")));
    expect(exit(globParamDoubleBacktick)).toBe(exit(globParamDoubleBacktick.replace('test -f', 'test  -f')));
    const globParamContinuationUnquoted = 'unset v; echo banner; a=(@("' + '${v:-a' + bs + '\n' + 'b}' + '"))' + globTail;
    expect(exit(globParamContinuationUnquoted)).toBe(exit('unset v; echo banner; a=(@("${v:-ab}"))' + globTail));
    expect(exit(globParamContinuationUnquoted)).toBe(exit(globParamContinuationUnquoted.replace('test -f', 'test  -f')));
    const globParamContinuationRaw = 'unset v; echo banner; a=(@(${v:-a' + bs + '\n' + 'b})); false';
    expect(exit(globParamContinuationRaw)).toBe(exit('unset v; echo banner; a=(@(${v:-ab})); false'));
    const globParamContinuationDouble = 'unset v; echo banner; a=(@("' + '${v:-"a' + bs + '\n' + 'b"}' + '"))' + globTail;
    expect(exit(globParamContinuationDouble)).toBe(exit('unset v; echo banner; a=(@("' + '${v:-"ab"}' + '"))' + globTail));
    const globParamContinuationSingle = 'unset v; echo banner; a=(@("' + "${v:-'a" + bs + '\n' + "b'}" + '"))' + globTail;
    expect(exit(globParamContinuationSingle)).toBe(exit('unset v; echo banner; a=(@("' + "${v:-'ab'}" + '"))' + globTail));
    const globParamContinuationSingleRaw = 'unset v; echo banner; a=(@(${v:-' + "'a" + bs + '\n' + "b'})); false";
    expect(exit(globParamContinuationSingleRaw)).not.toBe(exit("unset v; echo banner; a=(@(${v:-'ab'})); false"));
    const globParamAnsi = "unset v; echo banner; a=(@(${v:-$'can\\'t $(printf foo  bar)'})); false";
    expect(exit(globParamAnsi)).not.toBe(exit(globParamAnsi.replace('foo  bar', 'foo bar')));
    const globParamAnsiContinuation = "unset v; echo banner; a=(@(${v:-$'a" + bs + '\n' + "b'})); false";
    expect(exit(globParamAnsiContinuation)).not.toBe(exit("unset v; echo banner; a=(@(${v:-$'ab'})); false"));
    const globChildNestedBacktick = 'echo banner; a=(@("' + '$(printf "%s" "' + commentTick + 'printf ")  abc"' + commentTick + '"' + ')' + '"' + ')); test -f /__omc_review_missingA';
    expect(exit(globChildNestedBacktick)).not.toBe(exit(globChildNestedBacktick.replace('missingA', 'missingB')));
    expect(exit(globChildNestedBacktick)).toBe(exit(globChildNestedBacktick.replace('test -f', 'test  -f')));
    const globParamQuotedChild = 'unset v; echo banner; a=(@("' + '${v:-"$(printf ' + "'%s' 'a  b'" + ')"}' + '"))' + globTail;
    expect(exit(globParamQuotedChild)).toBe(exit(globParamQuotedChild.replace("printf '%s'", "printf   '%s'")));
    expect(exit(globParamQuotedChild)).not.toBe(exit(globParamQuotedChild.replace("'a  b'", "'a b'")));
    expect(exit(globParamQuotedChild)).toBe(exit(globParamQuotedChild.replace('test -f', 'test  -f')));
    const globParamDoubleRecursive = 'unset v w; echo banner; a=(@("' + '${v:-"${w:-$(printf ' + "'%s' 'a  b'" + ')}"}' + '"))' + globTail;
    expect(exit(globParamDoubleRecursive)).toBe(exit(globParamDoubleRecursive.replace("printf '%s'", "printf   '%s'")));
    expect(exit(globParamDoubleRecursive)).not.toBe(exit(globParamDoubleRecursive.replace("'a  b'", "'a b'")));
    expect(exit(globParamDoubleRecursive)).toBe(exit(globParamDoubleRecursive.replace('test -f', 'test  -f')));
    const globParamUnquotedRecursive = 'unset v w; echo banner; a=(@("' + '${v:-${w:-$(printf ' + "'%s' 'a  b'" + ')}}' + '"))' + globTail;
    expect(exit(globParamUnquotedRecursive)).toBe(exit(globParamUnquotedRecursive.replace("printf '%s'", "printf   '%s'")));
    expect(exit(globParamUnquotedRecursive)).not.toBe(exit(globParamUnquotedRecursive.replace("'a  b'", "'a b'")));
    expect(exit(globParamUnquotedRecursive)).toBe(exit(globParamUnquotedRecursive.replace('test -f', 'test  -f')));
    const globParamEscapesUnquoted = 'unset v; echo banner; a=(@("' + '${v:-a' + bs + '$b' + bs + '"c' + bs + '}d}' + '"))' + globTail;
    expect(exit(globParamEscapesUnquoted)).not.toBe(exit(globParamEscapesUnquoted.replace(bs + '$b', bs + '$e')));
    expect(exit(globParamEscapesUnquoted)).toBe(exit(globParamEscapesUnquoted.replace('test -f', 'test  -f')));
    const globParamEscapesDouble = 'unset v; echo banner; a=(@("' + '${v:-"a' + bs + '$b' + bs + '"c' + bs + '}d"}' + '"))' + globTail;
    expect(exit(globParamEscapesDouble)).not.toBe(exit(globParamEscapesDouble.replace(bs + '$b', bs + '$e')));
    expect(exit(globParamEscapesDouble)).toBe(exit(globParamEscapesDouble.replace('test -f', 'test  -f')));
    const globParamQuotedSingleLiteral = 'unset v; echo banner; a=(@("' + "${v:-'$(printf abc)'}" + '"))' + globTail;
    expect(exit(globParamQuotedSingleLiteral)).toBe(exit(globParamQuotedSingleLiteral.replace('printf abc', 'printf  abc')));
    expect(exit(globParamQuotedSingleLiteral)).not.toBe(exit(globParamQuotedSingleLiteral.replace('abc', 'abd')));
    expect(exit(globParamQuotedSingleLiteral)).toBe(exit(globParamQuotedSingleLiteral.replace('test -f', 'test  -f')));
    const globParamQuotedAnsiChild = 'unset v; echo banner; a=(@("' + "${v:-$'$(printf abc)'}" + '"))' + globTail;
    expect(exit(globParamQuotedAnsiChild)).toBe(exit(globParamQuotedAnsiChild.replace('printf abc', 'printf  abc')));
    expect(exit(globParamQuotedAnsiChild)).not.toBe(exit(globParamQuotedAnsiChild.replace('printf abc', 'printf abd')));
    const globLookupSubscript = "declare -A a=(['$(printf foo  bar)']=x); echo banner; a=(@(\"${a['$(printf foo  bar)']:-missing}\"))" + globTail;
    expect(exit(globLookupSubscript)).not.toBe(exit(globLookupSubscript.replace("['$(printf foo  bar)']:-", "['$(printf foo bar)']:-")));
    const globLookupAnsiSubscript = "declare -A a=([$'$(printf foo  bar)']=x); echo banner; a=(@(\"${a[$'$(printf foo  bar)']:-missing}\"))" + globTail;
    expect(exit(globLookupAnsiSubscript)).not.toBe(exit(globLookupAnsiSubscript.replace("$'$(printf foo  bar)'", "$'$(printf foo bar)'")));
    const globNestedPatternValue = "v='$(printf foo  bar)'; unset w; echo banner; a=(@(\"${v#${w:-'$(printf foo  bar)'}}\"))" + globTail;
    expect(exit(globNestedPatternValue)).not.toBe(exit(globNestedPatternValue.replace("w:-'$(printf foo  bar)'", "w:-'$(printf foo bar)'")));
    const globNestedSubscriptParam = "declare -A a=([x]=y); echo banner; a=(@(\"${a[${w:-'x'}]}\"))" + globTail;
    expect(exit(globNestedSubscriptParam)).toBe(exit(globNestedSubscriptParam.replace('test -f', 'test  -f')));
    const globExplicitlyQuotedNestedPattern = `v="'abc'"; unset w; echo banner; a=(@("\${v#"\${w:-'$(printf abc)'}"}"))` + globTail;
    expect(exit(globExplicitlyQuotedNestedPattern)).toBe(exit(globExplicitlyQuotedNestedPattern.replace('printf abc', 'printf  abc')));
    // Unquoted blanks inside associative-array assignment subscripts are key data.
    const assocKey = 'echo banner; declare -A a=([foo  bar]=x); declare -p a; false';
    expect(exit(assocKey)).not.toBe(exit(assocKey.replace('[foo  bar]', '[foo bar]')));
    expect(exit(assocKey)).toBe(exit(assocKey.replace('; declare -p', ';   declare -p')));
    const assocKeys = 'echo banner; declare -A a=([foo  bar]=x [baz  qux]=y); declare -p a; false';
    expect(exit(assocKeys)).not.toBe(exit(assocKeys.replace('[foo  bar]', '[foo bar]')));
    const standaloneArrayKey = 'echo banner; a=([foo  bar]=x); declare -p a; false';
    expect(exit(standaloneArrayKey)).not.toBe(exit(standaloneArrayKey.replace('[foo  bar]', '[foo bar]')));
    const appendArrayKey = 'echo banner; declare -A a=([foo  bar]+=x); declare -p a; false';
    expect(exit(appendArrayKey)).not.toBe(exit(appendArrayKey.replace('[foo  bar]', '[foo bar]')));
    const quotedArrayKey = 'echo banner; declare -A a=(["foo  bar"]=x); declare -p a; false';
    expect(exit(quotedArrayKey)).not.toBe(exit(quotedArrayKey.replace('"foo  bar"', '"foo bar"')));
    const singleQuotedArrayKey = "echo banner; declare -A a=(['foo  bar']=x); declare -p a; false";
    expect(exit(singleQuotedArrayKey)).not.toBe(exit(singleQuotedArrayKey.replace("'foo  bar'", "'foo bar'")));
    const escapedArrayKey = "echo banner; declare -A a=([foo\\ \\ bar]=x); declare -p a; false";
    expect(exit(escapedArrayKey)).not.toBe(exit(escapedArrayKey.replace('foo\\ \\ bar', 'foo\\ bar')));
    const nestedArrayKey = 'echo banner; declare -A a=([foo[0]]=x); declare -p a; false';
    expect(exit(nestedArrayKey)).toBe(exit(nestedArrayKey.replace('; declare -p', ';   declare -p')));
    const arrayBracketValue = 'echo banner; a=(/__omc_missing__ [x]); test -f "${a[0]}"';
    expect(exit(arrayBracketValue)).toBe(exit(arrayBracketValue.replace('; test -f', ';   test -f')));
    const multilineArrayKey = 'echo banner; declare -A a=([foo\nbar]=x); declare -p a; false';
    expect(exit(multilineArrayKey)).not.toBe(exit(multilineArrayKey.replace('foo\nbar', 'foo bar')));
    expect(exit(multilineArrayKey)).toBe(exit(multilineArrayKey.replace('; declare -p', ';   declare -p')));
    const escapedQuoteArrayKey = 'echo banner; declare -A a=(["foo\\"bar  baz"]=x); declare -p a; false';
    expect(exit(escapedQuoteArrayKey)).not.toBe(exit(escapedQuoteArrayKey.replace('bar  baz', 'bar baz')));
    expect(exit(escapedQuoteArrayKey)).toBe(exit(escapedQuoteArrayKey.replace('; declare -p', ';   declare -p')));
    const hashArrayKey = 'echo banner; declare -A a=([#one]=x); declare -p a; false';
    expect(exit(hashArrayKey)).not.toBe(exit(hashArrayKey.replace('#one', '#two')));
    expect(exit(hashArrayKey)).toBe(exit(hashArrayKey.replace('; declare -p', ';   declare -p')));
    const doubleQuotedSubscriptChildren = [
      'echo banner; declare -A a=(["$(printf "%s" "x]x")"  suffix]=x); declare -p a; false',
      'echo banner; declare -A a=(["`printf "]"`"  suffix]=x); declare -p a; false',
      'echo banner; declare -A a=(["${x:-]}"  suffix]=x); declare -p a; false',
    ];
    for (const command of doubleQuotedSubscriptChildren) {
      expect(exit(command)).not.toBe(exit(command.replace('  suffix]=', ' suffix]=')));
      expect(exit(command)).toBe(exit(command.replace('; declare -p', ';   declare -p')));
    }
    const directArrayAssignment = 'echo banner; declare -A a; a[foo  bar]=x; declare -p a; false';
    expect(exit(directArrayAssignment)).not.toBe(exit(directArrayAssignment.replace('foo  bar', 'foo bar')));
    expect(exit(directArrayAssignment)).toBe(exit(directArrayAssignment.replace('; declare -p', ';   declare -p')));
    const directArrayAppend = 'echo banner; declare -A a; a[foo  bar]+=x; declare -p a; false';
    expect(exit(directArrayAppend)).not.toBe(exit(directArrayAppend.replace('foo  bar', 'foo bar')));
    expect(exit(directArrayAppend)).toBe(exit(directArrayAppend.replace('; declare -p', ';   declare -p')));
    const prefixedDirectArrayAssignments = [
      'echo banner; declare -A a; v=1 a[foo  bar]=x; declare -p a; false',
      'echo banner; declare -A a; v=1 >/dev/null a[foo  bar]=x; declare -p a; false',
      'echo banner; declare -A a; >/dev/null a[foo  bar]=x; declare -p a; false',
      'echo banner; declare -A a; v=1 a[foo  bar]+=x; declare -p a; false',
      'echo banner; declare -A a; v+=1 a[foo  bar]=x; declare -p a; false',
      'echo banner; declare -A a; v+\\\n=1 a[foo  bar]=x; declare -p a; false',
      'echo banner; declare -A a; a\\\n[foo  bar]=x; declare -p a; false',
    ];
    for (const command of prefixedDirectArrayAssignments) {
      expect(exit(command)).not.toBe(exit(command.replace('foo  bar', 'foo bar')));
      expect(exit(command)).toBe(exit(command.replace('; declare -p', ';   declare -p')));
    }
    expect(exit('echo banner; declare -A a; v+=1 a[foo  bar]=x; declare -p a; false'))
      .toBe(exit('echo banner; declare -A a; v+\\\n=1 a[foo  bar]=x; declare -p a; false'));
    const spacedPrefixAssignment = 'echo banner; declare -A a; a[first key]=x a[foo  bar]=y; declare -p a; false';
    expect(exit(spacedPrefixAssignment)).not.toBe(exit(spacedPrefixAssignment.replace('foo  bar', 'foo bar')));
    expect(exit(spacedPrefixAssignment)).toBe(exit(spacedPrefixAssignment.replace('; declare -p', ';   declare -p')));
    const operatorTokenSubscriptPrefix = 'echo banner; declare -A a; a[x;;& y]=v a[foo  bar]=w; declare -p a; false';
    expect(exit(operatorTokenSubscriptPrefix)).not.toBe(exit(operatorTokenSubscriptPrefix.replace('foo  bar', 'foo bar')));
    expect(exit(operatorTokenSubscriptPrefix)).toBe(exit(operatorTokenSubscriptPrefix.replace('; declare -p', ';   declare -p')));
    const directAnsiContinuationSubscript = "echo banner; declare -A a; a[$\\\n'can\\'t]'  key]=x; declare -p a; false";
    expect(exit(directAnsiContinuationSubscript)).not.toBe(exit(directAnsiContinuationSubscript.replace('  key]=', ' key]=')));
    expect(exit(directAnsiContinuationSubscript)).toBe(exit(directAnsiContinuationSubscript.replace('; declare -p', ';   declare -p')));
    const compoundAnsiContinuationSubscript = "echo banner; declare -A a=([$\\\n'can\\'t]'  key]=x); declare -p a; false";
    expect(exit(compoundAnsiContinuationSubscript)).not.toBe(exit(compoundAnsiContinuationSubscript.replace('  key]=', ' key]=')));
    expect(exit(compoundAnsiContinuationSubscript)).toBe(exit(compoundAnsiContinuationSubscript.replace('; declare -p', ';   declare -p')));
    const lookupAnsiContinuationSubscript = "echo banner; declare -A a; echo ${a[$\\\n'can\\'t]'  key]}; false";
    expect(exit(lookupAnsiContinuationSubscript)).not.toBe(exit(lookupAnsiContinuationSubscript.replace('  key]', ' key]')));
    expect(exit(lookupAnsiContinuationSubscript)).toBe(exit(lookupAnsiContinuationSubscript.replace('; false', ';   false')));
    const directAssignmentNestedQuoteSubscript = "echo banner; declare -A a; a[$(echo \"$(printf '\")]')\")  key]=x; declare -p a; false";
    expect(exit(directAssignmentNestedQuoteSubscript)).not.toBe(exit(directAssignmentNestedQuoteSubscript.replace('  key]=', ' key]=')));
    expect(exit(directAssignmentNestedQuoteSubscript)).toBe(exit(directAssignmentNestedQuoteSubscript.replace('; declare -p', ';   declare -p')));
    const singleQuotedBackslashSubscript = "echo banner; declare -A a=(['foo\\'  bar]=x); declare -p a; false";
    expect(exit(singleQuotedBackslashSubscript)).not.toBe(exit(singleQuotedBackslashSubscript.replace("foo\\'  bar", "foo\\' bar")));
    expect(exit(singleQuotedBackslashSubscript)).toBe(exit(singleQuotedBackslashSubscript.replace('; declare -p', ';   declare -p')));
    const manyUnmatchedBrackets = 'a=(x' + '['.repeat(64000) + '); false';
    expect(exit(manyUnmatchedBrackets)).toBe(exit(manyUnmatchedBrackets.replace('; false', ';   false')));
    const nonAssignmentSubscriptArgument = 'echo banner; >/dev/null echo a[foo  bar]=x';
    expect(exit(nonAssignmentSubscriptArgument)).toBe(exit(nonAssignmentSubscriptArgument.replace('foo  bar', 'foo bar')));
    expect(exit('echo banner; a[foo  bar')).toBe(exit('echo banner; a[foo bar'));
    const truncatedExtglobChild = 'echo banner; a=(@($(printf fooa';
    expect(exit(truncatedExtglobChild)).not.toBe(exit('echo banner; a=(@($(printf foob'));
    const unfinishedStandaloneGlobs = [
      ['echo @(foo', 'echo @(bar'],
      ["echo @('a  b'", "echo @('a b'"],
      ['echo @(a\\ b', 'echo @(a b'],
    ];
    for (const [first, second] of unfinishedStandaloneGlobs) {
      expect(exit(first)).not.toBe(exit(second));
    }
    const continuationAfterSubscript = 'echo banner; declare -A a=([foo  bar]\\\n=x); declare -p a; false';
    expect(exit(continuationAfterSubscript)).not.toBe(exit(continuationAfterSubscript.replace('foo  bar', 'foo bar')));
    expect(exit(continuationAfterSubscript)).toBe(exit(continuationAfterSubscript.replace('; declare -p', ';   declare -p')));
    const directContinuationAfterSubscript = 'echo banner; declare -A a; a[foo  bar]\\\n=x; declare -p a; false';
    expect(exit(directContinuationAfterSubscript)).not.toBe(exit(directContinuationAfterSubscript.replace('foo  bar', 'foo bar')));
    expect(exit(directContinuationAfterSubscript)).toBe(exit(directContinuationAfterSubscript.replace('; declare -p', ';   declare -p')));
    const directContinuationAfterPlus = 'echo banner; declare -A a; a[foo  bar]+\\\n=x; declare -p a; false';
    expect(exit(directContinuationAfterPlus)).not.toBe(exit(directContinuationAfterPlus.replace('foo  bar', 'foo bar')));
    expect(exit(directContinuationAfterPlus)).toBe(exit(directContinuationAfterPlus.replace('; declare -p', ';   declare -p')));
    const quotedArrayElement = 'echo banner; declare -A a=(["v\\"q" [foo  bar]=x); declare -p a; false';
    expect(exit(quotedArrayElement)).not.toBe(exit(quotedArrayElement.replace('[foo  bar]', '[foo bar]')));
    expect(exit(quotedArrayElement)).toBe(exit(quotedArrayElement.replace('; declare -p', ';   declare -p')));
    const ansiArrayKey = "echo banner; declare -A a=([$'can\\'t'  key]=x); declare -p a; false";
    expect(exit(ansiArrayKey)).not.toBe(exit(ansiArrayKey.replace("'  key]=", "' key]=")));
    expect(exit(ansiArrayKey)).toBe(exit(ansiArrayKey.replace('; declare -p', ';   declare -p')));
    const ansiArrayElement = "echo banner; declare -A a=($'v\\'q' [foo  bar]=x); declare -p a; false";
    expect(exit(ansiArrayElement)).not.toBe(exit(ansiArrayElement.replace('[foo  bar]', '[foo bar]')));
    expect(exit(ansiArrayElement)).toBe(exit(ansiArrayElement.replace('; declare -p', ';   declare -p')));
    const substArrayKey = 'echo banner; declare -A a=([$(printf ])  key]=x); declare -p a; false';
    expect(exit(substArrayKey)).not.toBe(exit(substArrayKey.replace(')  key]=', ') key]=')));
    expect(exit(substArrayKey)).toBe(exit(substArrayKey.replace('; declare -p', ';   declare -p')));
    const subscriptSubstitutions = [
      "echo banner; declare -A a=([$(printf ']')  key]=x); declare -p a; false",
      'echo banner; declare -A a=([$(printf "]")  key]=x); declare -p a; false',
      "echo banner; declare -A a=([$(printf $']')  key]=x); declare -p a; false",
      "echo banner; declare -A a=([$(printf \\]])  key]=x); declare -p a; false",
      'echo banner; declare -A a=([$(echo $(printf ]))  key]=x); declare -p a; false',
      'echo banner; declare -A a=([$((1 + 2))  key]=x); declare -p a; false',
      'echo banner; declare -A a=([$(`printf ]`)  key]=x); declare -p a; false',
      'echo banner; declare -A a=([${x:-]}  key]=x); declare -p a; false',
      'echo banner; declare -A a=([$(printf "\\]")  key]=x); declare -p a; false',
      'echo banner; declare -A a=([$(`printf \\`]\\``)  key]=x); declare -p a; false',
      "echo banner; declare -A a=([$(printf $'c\\'t]')  key]=x); declare -p a; false",
    ];
    for (const command of subscriptSubstitutions) {
      expect(exit(command)).not.toBe(exit(command.replace('  key]=', ' key]=')));
      expect(exit(command)).toBe(exit(command.replace('; declare -p', ';   declare -p')));
    }
    // Spaces in Bash regex operands are data.
    const regex = "[[ 'a  b' =~ (a  b) ]] && echo matched || false";
    expect(exit(regex)).not.toBe(exit(regex.replace('(a  b)', '(a b)')));
    expect(exit(regex)).toBe(exit(regex.replace('=~ (', '=~   (')));
  });

  it('preserves quoted regex operands and closes at conditional boundaries', () => {
    const exit = (command) => errorSeriesKey('Bash', { command }, 'Exit code 1').key;
    // Single-quoted regex operands keep literal `]]`, escaped-looking text and whitespace.
    const singleQuotedRegex = `[[ 'a  b' =~ 'x]]  y' ]] && echo matched || false`;
    expect(exit(singleQuotedRegex)).not.toBe(exit(singleQuotedRegex.replace('x]]  y', 'x]] y')));
    expect(exit(singleQuotedRegex)).toBe(exit(singleQuotedRegex.replace(']] && echo matched || false', ']]   &&   echo matched ||   false')));
    // Double-quoted regex operands keep escaped quotes, literal `]]` and whitespace.
    const doubleQuotedRegex = String.raw`[[ 'a  b' =~ "x\"q]]  y" ]] && echo matched || false`;
    expect(exit(doubleQuotedRegex)).not.toBe(exit(doubleQuotedRegex.replace(']]  y', ']] y')));
    expect(exit(doubleQuotedRegex)).toBe(exit(doubleQuotedRegex.replace(']] && echo matched || false', ']]   &&   echo matched ||   false')));
    // A literal `=~` argument to echo is not a conditional regex operator.
    const echoRegexArg = 'echo =~; test -f /__omc_missing_one__';
    expect(exit(echoRegexArg)).not.toBe(exit('echo =~; test -f /__omc_missing_two__'));
    expect(exit(echoRegexArg)).toBe(exit('echo =~;   test -f /__omc_missing_one__'));
    // Escaped trailing blanks are regex data, not syntactic padding.
    const escapedSpaceRegex = String.raw`echo banner; [[ 'a ' =~ a\  ]] && echo matched; false`;
    const escapedTabRegex = `echo banner; [[ 'a ' =~ a\\\t ]] && echo matched; false`;
    expect(exit(escapedSpaceRegex)).not.toBe(exit(escapedTabRegex));
    expect(exit(escapedSpaceRegex)).toBe(exit(escapedSpaceRegex.replace('; false', ';   false')));
    const regexEscapedBracketMember = "echo banner; [[ ' ' =~ [\\ ] ]]; test -f /__omc_review_missing__";
    expect(exit(regexEscapedBracketMember)).toBe(exit(regexEscapedBracketMember.replace('test -f', 'test  -f')));
    const regexQuotedBracketMember = 'echo banner; [[ " " =~ [" "] ]]; test -f /__omc_review_missing__';
    expect(exit(regexQuotedBracketMember)).toBe(exit(regexQuotedBracketMember.replace('test -f', 'test  -f')));
    const regexSubstitutionBracketMember = 'echo banner; [[ a =~ [$(printf a)] ]]; test -f /__omc_review_missing__';
    expect(exit(regexSubstitutionBracketMember)).toBe(exit(regexSubstitutionBracketMember.replace('test -f', 'test  -f')));
    expect(exit(regexSubstitutionBracketMember)).not.toBe(exit(regexSubstitutionBracketMember.replace('printf a', 'printf b')));
    const regexSingleQuotedBracketMember = 'echo banner; [[ " " =~ [\' \'] ]]; test -f /__omc_review_missing__';
    expect(exit(regexSingleQuotedBracketMember)).toBe(exit(regexSingleQuotedBracketMember.replace('test -f', 'test  -f')));
    const regexAnsiQuotedBracketMember = String.raw`echo banner; [[ a =~ [$'a'] ]]; test -f /__omc_review_missing__`;
    expect(exit(regexAnsiQuotedBracketMember)).toBe(exit(regexAnsiQuotedBracketMember.replace('test -f', 'test  -f')));
    expect(exit(regexAnsiQuotedBracketMember)).not.toBe(exit(regexAnsiQuotedBracketMember.replace("[$'a']", "[$'b']")));
    const regexDoubleCaretBracketMember = 'echo banner; [[ x =~ [^^] ]]; test -f /__omc_review_missing__';
    expect(exit(regexDoubleCaretBracketMember)).toBe(exit(regexDoubleCaretBracketMember.replace('test -f', 'test  -f')));
    const regexDollarBracketMember = "echo banner; [[ '$' =~ [$] ]]; test -f /__omc_review_missing__";
    expect(exit(regexDollarBracketMember)).toBe(exit(regexDollarBracketMember.replace('test -f', 'test  -f')));
    const regexGroupClosingData = 'echo banner; [[ "a ]] b" =~ (a ]] b) ]]; test -f /__omc_review_missing__';
    expect(exit(regexGroupClosingData)).toBe(exit(regexGroupClosingData.replace('test -f', 'test  -f')));
    const paramQuotedSingleLiteral = "unset v; echo banner; echo \"${v:-'$(printf abc)'}\"; false";
    expect(exit(paramQuotedSingleLiteral)).toBe(exit(paramQuotedSingleLiteral.replace('printf abc', 'printf  abc')));
    expect(exit(paramQuotedSingleLiteral)).not.toBe(exit(paramQuotedSingleLiteral.replace('abc', 'abd')));
    const paramPatternQuotedLiteral = `v='$(printf foo  bar)'; echo banner; printf '<%s>\\n' "\${v#'$(printf foo  bar)'}"; false`;
    expect(exit(paramPatternQuotedLiteral)).not.toBe(exit(paramPatternQuotedLiteral.replace("#'$(printf foo  bar)'", "#'$(printf foo bar)'")));
    expect(exit(paramPatternQuotedLiteral)).toBe(exit(paramPatternQuotedLiteral.replace('; false', ';   false')));
    const paramPatternCommandChild = `v='$(printf foo  bar)'; echo banner; printf '<%s>\\n' "\${v#$(printf foo  bar)}"; false`;
    expect(exit(paramPatternCommandChild)).toBe(exit(paramPatternCommandChild.replace('${v#$(printf foo  bar)}', '${v#$(printf foo   bar)}')));
    const regexParamQuotedSingleLiteral = "unset v; echo banner; [[ x =~ \"${v:-'$(printf abc)'}\" ]]; false";
    expect(exit(regexParamQuotedSingleLiteral)).toBe(exit(regexParamQuotedSingleLiteral.replace('printf abc', 'printf  abc')));
    expect(exit(regexParamQuotedSingleLiteral)).not.toBe(exit(regexParamQuotedSingleLiteral.replace('abc', 'abd')));
    const regexParamQuotedAnsiChild = "unset v; echo banner; [[ x =~ \"${v:-$'$(printf abc)'}\" ]]; false";
    expect(exit(regexParamQuotedAnsiChild)).toBe(exit(regexParamQuotedAnsiChild.replace('printf abc', 'printf  abc')));
    expect(exit(regexParamQuotedAnsiChild)).not.toBe(exit(regexParamQuotedAnsiChild.replace('printf abc', 'printf abd')));
    const regexLookupSubscript = "declare -A a=(['$(printf foo  bar)']=x); echo banner; [[ x =~ \"${a['$(printf foo  bar)']:-missing}\" ]]; false";
    expect(exit(regexLookupSubscript)).not.toBe(exit(regexLookupSubscript.replace("['$(printf foo  bar)']:-", "['$(printf foo bar)']:-")));
    const regexLookupAnsiSubscript = "declare -A a=([$'$(printf foo  bar)']=x); echo banner; [[ x =~ \"${a[$'$(printf foo  bar)']:-missing}\" ]]; false";
    expect(exit(regexLookupAnsiSubscript)).not.toBe(exit(regexLookupAnsiSubscript.replace("$'$(printf foo  bar)'", "$'$(printf foo bar)'")));
    const regexNestedPatternValue = "v='$(printf foo  bar)'; unset w; echo banner; [[ x =~ \"${v#${w:-'$(printf foo  bar)'}}\" ]]; false";
    expect(exit(regexNestedPatternValue)).not.toBe(exit(regexNestedPatternValue.replace("w:-'$(printf foo  bar)'", "w:-'$(printf foo bar)'")));
    const regexNestedSubscriptParam = "declare -A a=([x]=y); echo banner; [[ x =~ \"${a[${w:-'x'}]}\" ]]; false";
    expect(exit(regexNestedSubscriptParam)).toBe(exit(regexNestedSubscriptParam.replace('; false', ';   false')));
    const regexExplicitlyQuotedNestedPattern = `v="'abc'"; unset w; echo banner; [[ x =~ "\${v#"\${w:-'$(printf abc)'}"}" ]]; false`;
    expect(exit(regexExplicitlyQuotedNestedPattern)).toBe(exit(regexExplicitlyQuotedNestedPattern.replace('printf abc', 'printf  abc')));
    const regexParamPatternQuotedLiteral = `unset v; echo banner; [[ x =~ "\${v#'$(printf foo  bar)'}" ]]; false`;
    expect(exit(regexParamPatternQuotedLiteral)).not.toBe(exit(regexParamPatternQuotedLiteral.replace("#'$(printf foo  bar)'", "#'$(printf foo bar)'")));
    const terminatedNewline = 'echo banner;\nfalse';
    expect(exit(terminatedNewline)).toBe(exit('echo banner; false'));
    const awayNewline = 'echo banner &\nfalse';
    expect(exit(awayNewline)).toBe(exit('echo banner & false'));
    const commandNewline = 'echo banner\nfalse';
    expect(exit(commandNewline)).not.toBe(exit('echo banner false'));
    // A regex operand ends before the next conditional expression.
    const conditionalAnd = '[[ abc =~ a && -f /__omc_missing__ ]]';
    expect(exit(conditionalAnd)).toBe(exit(conditionalAnd.replace('&& -f', '&&   -f')));
    const conditionalKeywordOperands = 'echo banner; [[ x == x && case == case ]]; [[ "a  b" =~ (a  b) ]] && echo matched; false';
    expect(exit(conditionalKeywordOperands)).not.toBe(exit(conditionalKeywordOperands.replace('(a  b)', '(a b)')));
    expect(exit(conditionalKeywordOperands)).toBe(exit(conditionalKeywordOperands.replace(']] && echo', ']]   &&   echo')));
    const conditionalOr = '[[ abc =~ a || -f /__omc_missing__ ]]';
    expect(exit(conditionalOr)).toBe(exit(conditionalOr.replace('|| -f', '||   -f')));
    // A bracket-expression closer is regex data, not the conditional terminator.
    const bracketClassRegex = String.raw`echo banner; [[ 'a  b' =~ ([[:alpha:]]  b) ]] && echo matched; false`;
    expect(exit(bracketClassRegex)).not.toBe(exit(bracketClassRegex.replace(']]  b', ']] b')));
    expect(exit(bracketClassRegex)).toBe(exit(bracketClassRegex.replace(']] && echo', ']]   &&   echo')));
    // ANSI-C quoting in a regex operand keeps escaped apostrophes inside the word.
    const ansiRegex = String.raw`echo banner; [[ "can't" =~ $'can\'t' ]]; test -f /__omc_missing_one__`;
    expect(exit(ansiRegex)).not.toBe(exit(ansiRegex.replace('__omc_missing_one__', '__omc_missing_two__')));
    expect(exit(ansiRegex)).toBe(exit(ansiRegex.replace('; test -f', ';   test   -f')));
    // Function bodies start a fresh command for locating conditional regex operators.
    const functionBodyRegex = "function f { [[ 'a  b' =~ (a  b) ]] && echo matched; }; echo banner; f; false";
    expect(exit(functionBodyRegex)).not.toBe(exit(functionBodyRegex.replace('(a  b)', '(a b)')));
    expect(exit(functionBodyRegex)).toBe(exit(functionBodyRegex.replace(']] && echo', ']]   &&   echo')));
    const functionBodyConditional = 'function f [[ "a  b" =~ (a  b) ]]; echo banner; f && echo matched; false';
    expect(exit(functionBodyConditional)).not.toBe(exit(functionBodyConditional.replace('(a  b)', '(a b)')));
    expect(exit(functionBodyConditional)).toBe(exit(functionBodyConditional.replace('; echo', ';   echo')));
    const functionBodyCase = 'function f case x in x) [[ "a  b" =~ (a  b) ]] && echo matched;; esac; echo banner; f; false';
    expect(exit(functionBodyCase)).not.toBe(exit(functionBodyCase.replace('(a  b)', '(a b)')));
    expect(exit(functionBodyCase)).toBe(exit(functionBodyCase.replace('; echo banner', ';   echo banner')));
    const functionBodyIf = 'function f if [[ "a  b" =~ (a  b) ]]; then echo matched; fi; echo banner; f; false';
    expect(exit(functionBodyIf)).not.toBe(exit(functionBodyIf.replace('(a  b)', '(a b)')));
    expect(exit(functionBodyIf)).toBe(exit(functionBodyIf.replace('; echo banner', ';   echo banner')));
    const functionBodyWhile = 'function f while [[ "a  b" =~ (a  b) ]]; do echo matched; break; done; echo banner; f; false';
    expect(exit(functionBodyWhile)).not.toBe(exit(functionBodyWhile.replace('(a  b)', '(a b)')));
    expect(exit(functionBodyWhile)).toBe(exit(functionBodyWhile.replace('; echo banner', ';   echo banner')));
    const functionHeaderParens = 'function f() { [[ "a  b" =~ (a  b) ]] && echo matched; }; echo banner; f; false';
    expect(exit(functionHeaderParens)).not.toBe(exit(functionHeaderParens.replace('(a  b)', '(a b)')));
    expect(exit(functionHeaderParens)).toBe(exit(functionHeaderParens.replace('; echo banner', ';   echo banner')));
    // A literal opening bracket inside a regex class does not nest another class.
    const literalBracketRegex = String.raw`echo banner; [[ '[' =~ [[] ]]; test -f /__omc_missing_one__`;
    expect(exit(literalBracketRegex)).not.toBe(exit(literalBracketRegex.replace('__omc_missing_one__', '__omc_missing_two__')));
    expect(exit(literalBracketRegex)).toBe(exit(literalBracketRegex.replace('; test -f', ';   test   -f')));
    const bracketWordRegex = String.raw`echo banner; [[ 'a]]a  b' =~ a]](a  b) ]] && echo matched; false`;
    expect(exit(bracketWordRegex)).not.toBe(exit(bracketWordRegex.replace('(a  b)', '(a b)')));
    expect(exit(bracketWordRegex)).toBe(exit(bracketWordRegex.replace(']] && echo', ']]   &&   echo')));
    // A continuation inside =~ is the regex operator, and a group closer ends the operand.
    const joinedRegexOperator = `echo banner; [[ 'a  b' =\\\n~ (a  b) ]] && echo matched; false`;
    expect(exit(joinedRegexOperator)).not.toBe(exit(joinedRegexOperator.replace('(a  b)', '(a b)')));
    expect(exit(joinedRegexOperator)).toBe(exit(joinedRegexOperator.replace(']] && echo', ']]   &&   echo')));
    const groupedRegex = '[[ ( abc =~ a ) && -f /__omc_missing__ ]]';
    expect(exit(groupedRegex)).toBe(exit(groupedRegex.replace('a )', 'a   )')));
    const groupedRegexData = "[[ ( 'a  b' =~ (a  b) ) && -f /__omc_missing__ ]]";
    expect(exit(groupedRegexData)).not.toBe(exit(groupedRegexData.replace('(a  b)', '(a b)')));
    expect(exit(groupedRegexData)).toBe(exit(groupedRegexData.replace(') && -f', ')   &&   -f')));
    const groupedAndRegex = String.raw`echo banner; [[ 'a&&  b' =~ (a&&  b) ]] && echo matched; false`;
    expect(exit(groupedAndRegex)).not.toBe(exit(groupedAndRegex.replace('(a&&  b)', '(a&& b)')));
    expect(exit(groupedAndRegex)).toBe(exit(groupedAndRegex.replace(']] && echo', ']]   &&   echo')));
    const groupedOrRegex = String.raw`echo banner; [[ 'a||  b' =~ (a||  b) ]] && echo matched; false`;
    expect(exit(groupedOrRegex)).not.toBe(exit(groupedOrRegex.replace('(a||  b)', '(a|| b)')));
    expect(exit(groupedOrRegex)).toBe(exit(groupedOrRegex.replace(']] && echo', ']]   &&   echo')));
    // A literal dollar before a non-newline escape keeps its context and quoted data.
    const literalDollarEscape = String.raw`echo $\x'a  b'; test -f /__omc_missing__`;
    expect(exit(literalDollarEscape)).not.toBe(exit(literalDollarEscape.replace('a  b', 'a b')));
    expect(exit(literalDollarEscape)).toBe(exit(literalDollarEscape.replace('test -f', 'test  -f')));
    // Escaped nested backticks inside an outer backtick substitution open a child context.
    const escapedBacktick = 'x=`printf "%s" "\\`printf "/__omc_missing__a  b"\\`"`; test -f "$x"';
    expect(exit(escapedBacktick)).not.toBe(exit(escapedBacktick.replace('a  b', 'a b')));
    expect(exit(escapedBacktick)).toBe(exit(escapedBacktick.replace('; test -f', ';   test   -f')));
    const doubledBackslashBacktick = 'x=`printf "%s" "/__omc_missing__a\\\\"  b"`; test -f "$x"';
    expect(exit(doubledBackslashBacktick)).not.toBe(exit(doubledBackslashBacktick.replace('  b', ' b')));
    expect(exit(doubledBackslashBacktick)).toBe(exit(doubledBackslashBacktick.replace('; test -f', ';   test   -f')));
    const joinedAnsiQuote = "x=$\\\n'can\\'t  stop'; test -f \"$x\"";
    expect(exit(joinedAnsiQuote)).not.toBe(exit(joinedAnsiQuote.replace('t  stop', 't stop')));
    expect(exit(joinedAnsiQuote)).toBe(exit(joinedAnsiQuote.replace('; test -f', ';   test   -f')));
    // Nested substitutions in regex operands update their own quote state.
    const nestedRegexSubst = String.raw`echo banner; [[ "&&  x" =~ "$(printf "&&  x")" ]] && echo matched; false`;
    expect(exit(nestedRegexSubst)).not.toBe(exit(nestedRegexSubst.replace('printf "&&  x"', 'printf "&& x"')));
    expect(exit(nestedRegexSubst)).toBe(exit(nestedRegexSubst.replace(']] && echo', ']]   &&   echo')));
    // Line continuations are removed before buffering regex escapes.
    const bs = '\\';
    const regexContinuation = 'echo banner; [[ ab =~ a' + bs + '\n' + 'b ]] && echo matched; false';
    expect(exit(regexContinuation)).toBe(exit('echo banner; [[ ab =~ ab ]] && echo matched; false'));
    const quotedRegexContinuation = 'echo banner; [[ ab =~ "a' + bs + '\n' + 'b" ]] && echo matched; false';
    expect(exit(quotedRegexContinuation)).toBe(exit('echo banner; [[ ab =~ "ab" ]] && echo matched; false'));
    // Three raw backslashes before `$` leave one child backslash inside a backtick.
    const tripleBackslashBacktick = 'x=`printf "%s" "/__omc_missing__a' + bs.repeat(3) + '$(a  b)"`; test -f "$x"';
    expect(exit(tripleBackslashBacktick)).not.toBe(exit(tripleBackslashBacktick.replace('a  b', 'a b')));
    expect(exit(tripleBackslashBacktick)).toBe(exit(tripleBackslashBacktick.replace('; test -f', ';   test   -f')));
    // ANSI-C regex operands retain backslash-LF as string data.
    const ansiRegexContinuation = "echo banner; [[ $'a" + bs + '\n' + "b' =~ $'a" + bs + '\n' + "b' ]] && echo matched; false";
    const ansiRegexJoinedRhs = "echo banner; [[ $'a" + bs + '\n' + "b' =~ $'ab' ]] && echo matched; false";
    expect(exit(ansiRegexContinuation)).not.toBe(exit(ansiRegexJoinedRhs));
    expect(exit(ansiRegexContinuation)).toBe(exit(ansiRegexContinuation.replace(']] && echo', ']]   &&   echo')));
    // A literal operand brace does not nest a parameter expansion.
    const braceLiteralRegex = 'unset v; [[ x =~ "${v:-{}" ]]; test -f /__omc_missing_30b0__';
    expect(exit(braceLiteralRegex)).toBe(exit(braceLiteralRegex.replace('; test -f', ';   test   -f')));
    // Insignificant blanks inside command substitutions leave the regex command key unchanged.
    const regexChildBlank = '[[ abc =~ "$(printf abc)" ]]; test -f /__omc_missing_30b0__';
    expect(exit(regexChildBlank)).toBe(exit(regexChildBlank.replace('printf abc', 'printf  abc')));
    // Regex-substitution child contexts preserve their own quotes, escapes and nesting.
    const regexChildSingle = "echo banner; [[ x =~ \"$(printf '%s' 'a  b')\" ]] && echo matched; false";
    expect(exit(regexChildSingle)).not.toBe(exit(regexChildSingle.replace("'a  b'", "'a b'")));
    expect(exit(regexChildSingle)).toBe(exit(regexChildSingle.replace(']] && echo', ']]   &&   echo')));
    const regexChildAnsi = String.raw`echo banner; [[ x =~ "$(printf '%s' $'a\'t  b')" ]] && echo matched; false`;
    expect(exit(regexChildAnsi)).not.toBe(exit(regexChildAnsi.replace('  b', ' b')));
    expect(exit(regexChildAnsi)).toBe(exit(regexChildAnsi.replace(']] && echo', ']]   &&   echo')));
    const regexChildEscapedDouble = String.raw`echo banner; [[ x =~ "$(printf '%s' "a\"  q")" ]] && echo matched; false`;
    expect(exit(regexChildEscapedDouble)).not.toBe(exit(regexChildEscapedDouble.replace('  q', ' q')));
    expect(exit(regexChildEscapedDouble)).toBe(exit(regexChildEscapedDouble.replace(']] && echo', ']]   &&   echo')));
    const regexChildEscape = String.raw`echo banner; [[ x =~ "$(printf '%s' a\ b)" ]] && echo matched; false`;
    expect(exit(regexChildEscape)).not.toBe(exit(regexChildEscape.replace('a\\ b', 'a\\  b')));
    expect(exit(regexChildEscape)).toBe(exit(regexChildEscape.replace(']] && echo', ']]   &&   echo')));
    const regexChildNested = String.raw`echo banner; [[ x =~ "$(printf '%s' "$(printf 'a  b')")" ]] && echo matched; false`;
    expect(exit(regexChildNested)).not.toBe(exit(regexChildNested.replace("'a  b'", "'a b'")));
    expect(exit(regexChildNested)).toBe(exit(regexChildNested.replace(']] && echo', ']]   &&   echo')));
    const regexChildParens = String.raw`echo banner; [[ x =~ "$( (printf 'a  b') )" ]] && echo matched; false`;
    expect(exit(regexChildParens)).not.toBe(exit(regexChildParens.replace("'a  b'", "'a b'")));
    expect(exit(regexChildParens)).toBe(exit(regexChildParens.replace(']] && echo', ']]   &&   echo')));
    const regexChildBrace = "echo banner; [[ x =~ \"$(printf '%s' \"${undefined:-a  b}\")\" ]] && echo matched; false";
    expect(exit(regexChildBrace)).not.toBe(exit(regexChildBrace.replace('a  b', 'a b')));
    expect(exit(regexChildBrace)).toBe(exit(regexChildBrace.replace(']] && echo', ']]   &&   echo')));
    const regexChildNestedBrace = "echo banner; [[ x =~ \"$(printf '%s' \"${undefined:-${other:-a  b}}\")\" ]] && echo matched; false";
    expect(exit(regexChildNestedBrace)).not.toBe(exit(regexChildNestedBrace.replace('a  b', 'a b')));
    expect(exit(regexChildNestedBrace)).toBe(exit(regexChildNestedBrace.replace(']] && echo', ']]   &&   echo')));
    // Unquoted regex operands enter substitution contexts too.
    const unquotedRegexChild = "echo banner; [[ x =~ $(printf '%s' 'a  b') ]] && echo matched; false";
    expect(exit(unquotedRegexChild)).not.toBe(exit(unquotedRegexChild.replace("'a  b'", "'a b'")));
    expect(exit(unquotedRegexChild)).toBe(exit(unquotedRegexChild.replace("printf '%s'", "printf   '%s'")));
    expect(exit(unquotedRegexChild)).toBe(exit(unquotedRegexChild.replace(']] && echo', ']]   &&   echo')));
    const unquotedRegexBrace = 'echo banner; [[ x =~ ${undefined:-a  b} ]] && echo matched; false';
    expect(exit(unquotedRegexBrace)).not.toBe(exit(unquotedRegexBrace.replace('a  b', 'a b')));
    expect(exit(unquotedRegexBrace)).toBe(exit(unquotedRegexBrace.replace(']] && echo', ']]   &&   echo')));
    // A subshell separator inside a regex command substitution is preserved.
    const regexChildSubshellSep = 'unset true; echo banner; [[ x =~ "$( (true) )" ]] && echo matched; false';
    const regexChildArith = 'unset true; echo banner; [[ x =~ "$((true))" ]] && echo matched; false';
    expect(exit(regexChildSubshellSep)).not.toBe(exit(regexChildArith));
    // Heredoc bodies inside regex substitutions keep literal backslash-LF data.
    const heredocRegexChild = "echo banner; [[ x =~ \"$(cat <<'EOF'\na" + bs + "\nb\nEOF\n)\" ]] && echo matched; false";
    const heredocRegexJoined = "echo banner; [[ x =~ \"$(cat <<'EOF'\nab\nEOF\n)\" ]] && echo matched; false";
    expect(exit(heredocRegexChild)).not.toBe(exit(heredocRegexJoined));
    const regexSubscriptChild = 'echo banner; [[ \'foo #one\' =~ "$(declare -A a=([foo #one]=x); echo "${!a[@]}")" ]] && echo matched; false';
    expect(exit(regexSubscriptChild)).not.toBe(exit(regexSubscriptChild.replace('[foo #one]', '[foo #two]')));
    expect(exit(regexSubscriptChild)).toBe(exit(regexSubscriptChild.replace('; false', ';   false')));
    const paramSubscriptChild = 'echo banner; echo ${x:-$(declare -A a=([foo #one]=x); echo "${!a[@]}")}; false';
    expect(exit(paramSubscriptChild)).not.toBe(exit(paramSubscriptChild.replace('[foo #one]', '[foo #two]')));
    expect(exit(paramSubscriptChild)).toBe(exit(paramSubscriptChild.replace('; false', ';   false')));
    // Backtick substitutions inside regex operands keep their own quote context.
    const regexBacktickChild = 'echo banner; [[ "&&  x" =~ "`printf "&&  x"`" ]] && echo matched; false';
    expect(exit(regexBacktickChild)).not.toBe(exit(regexBacktickChild.replace('printf "&&  x"', 'printf "&& x"')));
    expect(exit(regexBacktickChild)).toBe(exit(regexBacktickChild.replace(']] && echo', ']]   &&   echo')));
    // Array-element separator newlines normalize like blanks.
    const arrayBlankSep = 'a=(/__omc_missing__ x); test -f "${a[0]}"';
    expect(exit(arrayBlankSep)).toBe(exit(arrayBlankSep.replace('__ x', '__\nx')));
    const regexUnquotedBacktick = 'echo banner; [[ "&&  x" =~ `printf "&&  x"` ]] && echo matched; false';
    expect(exit(regexUnquotedBacktick)).not.toBe(exit(regexUnquotedBacktick.replace('printf "&&  x"', 'printf "&& x"')));
    expect(exit(regexUnquotedBacktick)).toBe(exit(regexUnquotedBacktick.replace(']] && echo', ']]   &&   echo')));
    const regexCaseChild = String.raw`echo banner; [[ "&&  x" =~ "$(case x in x) printf "&&  x" ;; esac)" ]] && echo matched; false`;
    expect(exit(regexCaseChild)).not.toBe(exit(regexCaseChild.replace('printf "&&  x"', 'printf "&& x"')));
    expect(exit(regexCaseChild)).toBe(exit(regexCaseChild.replace(']] && echo', ']]   &&   echo')));
    const recursiveRegexChild = String.raw`echo banner; [[ yes =~ "$(printf %s "$( [[ 'aa  b' =~ a(a  b) ]] && printf yes || printf no )")" ]] && echo matched; false`;
    expect(exit(recursiveRegexChild)).not.toBe(exit(recursiveRegexChild.replace('a(a  b)', 'a(a b)')));
    expect(exit(recursiveRegexChild)).toBe(exit(recursiveRegexChild.replace(']] && echo', ']]   &&   echo')));
    const regexTrailingNewline = 'echo banner; [[ abc =~ abc\n]]; false';
    expect(exit(regexTrailingNewline)).toBe(exit('echo banner; [[ abc =~ abc ]]; false'));
    const regexInnerNewline = 'echo banner; [[ x =~ (a\nb) ]] && echo matched; false';
    expect(exit(regexInnerNewline)).not.toBe(exit(regexInnerNewline.replace('\n', ' ')));
    const regexCommentChild = "echo banner; [[ abc =~ \"$(printf abc # don't\n)\" ]]; test -f /__omc_review_missing__";
    expect(exit(regexCommentChild)).toBe(exit(regexCommentChild.replace('test -f', 'test  -f')));
    const regexChildSubshellNewline = 'echo banner; [[ x =~ "$(\n(true)\n)" ]] && echo matched; false';
    const regexChildSubshellSpace = 'echo banner; [[ x =~ "$( (true) )" ]] && echo matched; false';
    expect(exit(regexChildSubshellNewline)).not.toBe(exit(regexChildSubshellSpace));
    const paramHashData = 'unset v; echo banner; [[ "a #one" =~ "${v:-a #one}" ]] && echo matched; false';
    expect(exit(paramHashData)).not.toBe(exit(paramHashData.replace('v:-a #one}', 'v:-a #two}')));
    const escapedHashArg = String.raw`echo banner; [[ "a #one" =~ "$(printf %s a\ #one)" ]] && echo matched; false`;
    expect(exit(escapedHashArg)).not.toBe(exit(escapedHashArg.replace('a\\ #one', 'a\\ #two')));
    const timeRegex = String.raw`echo banner; time -p [[ 'a  b' =~ (a  b) ]] && echo matched; false`;
    expect(exit(timeRegex)).not.toBe(exit(timeRegex.replace('(a  b)', '(a b)')));
    expect(exit(timeRegex)).toBe(exit(timeRegex.replace(']] && echo', ']]   &&   echo')));
    const timeTerminatorRegex = String.raw`echo banner; time -- [[ 'a  b' =~ (a  b) ]] && echo matched; false`;
    expect(exit(timeTerminatorRegex)).not.toBe(exit(timeTerminatorRegex.replace('(a  b)', '(a b)')));
    expect(exit(timeTerminatorRegex)).toBe(exit(timeTerminatorRegex.replace(']] && echo', ']]   &&   echo')));
    let nestedRegexChain = 'printf x';
    for (let depth = 0; depth < 20; depth++) nestedRegexChain = '[[ x =~ "$(' + nestedRegexChain + ')" ]]';
    const nestedRegexChainCommand = 'echo banner; ' + nestedRegexChain + '; false';
    expect(exit(nestedRegexChainCommand)).toBe(exit(nestedRegexChainCommand.replace('; false', ';   false')));
    const nonArrayGlob = 'echo banner; [[ abc == @("$(printf abc)") ]]; false';
    expect(exit(nonArrayGlob)).toBe(exit(nonArrayGlob.replace('printf abc', 'printf  abc')));
    const conditionalNewline = 'echo banner; [[\nabc =~ abc ]]; false';
    expect(exit(conditionalNewline)).toBe(exit('echo banner; [[ abc =~ abc ]]; false'));
    const regexChildQuotedContinuation = "echo banner; [[ x =~ \"$(printf '%s' \"a" + bs + "\nb\")\" ]] && echo matched; false";
    const regexChildQuotedJoined = "echo banner; [[ x =~ \"$(printf '%s' \"ab\")\" ]] && echo matched; false";
    expect(exit(regexChildQuotedContinuation)).toBe(exit(regexChildQuotedJoined));
    expect(exit(regexChildQuotedContinuation)).toBe(exit(regexChildQuotedContinuation.replace(']] && echo', ']]   &&   echo')));
    const regexChildUnquotedContinuation = "echo banner; [[ x =~ \"$(printf '%s' a" + bs + "\nb)\" ]] && echo matched; false";
    expect(exit(regexChildUnquotedContinuation)).toBe(exit("echo banner; [[ x =~ \"$(printf '%s' ab)\" ]] && echo matched; false"));
    expect(exit(regexChildUnquotedContinuation)).toBe(exit(regexChildUnquotedContinuation.replace(']] && echo', ']]   &&   echo')));
    const regexBacktickComment = 'echo banner; [[ abc =~ "`printf abc # comment`" ]] && echo one; false';
    expect(exit(regexBacktickComment)).not.toBe(exit(regexBacktickComment.replace('echo one', 'echo two')));
    expect(exit(regexBacktickComment)).toBe(exit(regexBacktickComment.replace(']] && echo', ']]   &&   echo')));
    const regexBacktickEscapedDollar = 'echo banner; [[ "&&  x" =~ "`printf "%s" "\\$(printf "&&  x")"`" ]] && echo matched; false';
    expect(exit(regexBacktickEscapedDollar)).not.toBe(exit(regexBacktickEscapedDollar.replace('printf "&&  x"', 'printf "&& x"')));
    expect(exit(regexBacktickEscapedDollar)).toBe(exit(regexBacktickEscapedDollar.replace(']] && echo', ']]   &&   echo')));
    const joinedConditionalOpen = 'echo banner; [\\\n[ "a  b" =~ (a  b) ]] && echo matched; false';
    expect(exit(joinedConditionalOpen)).not.toBe(exit(joinedConditionalOpen.replace('(a  b)', '(a b)')));
    expect(exit(joinedConditionalOpen)).toBe(exit(joinedConditionalOpen.replace(']] && echo', ']]   &&   echo')));
    const commentSlash = '\\';
    const commentTick = '`';
    const embeddedBacktickComment = 'echo banner; [[ abc =~ "' + commentTick + 'printf abc # comment ' + commentSlash + commentTick + ' still ' + commentSlash + commentSlash + commentTick + '" ]] && echo one; false';
    expect(exit(embeddedBacktickComment)).not.toBe(exit(embeddedBacktickComment.replace('echo one', 'echo two')));
    expect(exit(embeddedBacktickComment)).toBe(exit(embeddedBacktickComment.replace(']] && echo', ']]   &&   echo')));
    const coprocRegex = String.raw`echo banner; coproc { [[ "a  b" =~ (a  b) ]]; echo $? >&2; }; wait; false`;
    expect(exit(coprocRegex)).not.toBe(exit(coprocRegex.replace('(a  b)', '(a b)')));
    const coprocNamed = String.raw`echo banner; coproc MY { [[ "a  b" =~ (a  b) ]]; }; false`;
    expect(exit(coprocNamed)).not.toBe(exit(coprocNamed.replace('(a  b)', '(a b)')));
    const coprocNamedIf = String.raw`echo banner; coproc NAME if [[ "a  b" =~ (a  b) ]]; then echo yes >&2; else echo no >&2; fi; wait; false`;
    expect(exit(coprocNamedIf)).not.toBe(exit(coprocNamedIf.replace('(a  b)', '(a b)')));
    expect(exit(coprocNamedIf)).toBe(exit(coprocNamedIf.replace('; wait', ';   wait')));
    const coprocNamedSubshell = String.raw`echo banner; coproc NAME ( [[ "a  b" =~ (a  b) ]] && echo matched ); wait; false`;
    expect(exit(coprocNamedSubshell)).not.toBe(exit(coprocNamedSubshell.replace('(a  b)', '(a b)')));
    expect(exit(coprocNamedSubshell)).toBe(exit(coprocNamedSubshell.replace('; wait', ';   wait')));
    const coprocNamedWhile = String.raw`echo banner; coproc NAME while [[ "a  b" =~ (a  b) ]]; do echo yes >&2; break; done; wait; false`;
    expect(exit(coprocNamedWhile)).not.toBe(exit(coprocNamedWhile.replace('(a  b)', '(a b)')));
    expect(exit(coprocNamedWhile)).toBe(exit(coprocNamedWhile.replace('; wait', ';   wait')));
    const coprocNamedUntil = String.raw`echo banner; coproc NAME until [[ "a  b" =~ (a  b) ]]; do echo yes >&2; break; done; wait; false`;
    expect(exit(coprocNamedUntil)).not.toBe(exit(coprocNamedUntil.replace('(a  b)', '(a b)')));
    expect(exit(coprocNamedUntil)).toBe(exit(coprocNamedUntil.replace('; wait', ';   wait')));
    const coprocNamedFor = String.raw`echo banner; coproc NAME for x in a; do [[ "a  b" =~ (a  b) ]]; done; wait; false`;
    expect(exit(coprocNamedFor)).not.toBe(exit(coprocNamedFor.replace('(a  b)', '(a b)')));
    expect(exit(coprocNamedFor)).toBe(exit(coprocNamedFor.replace('; wait', ';   wait')));
    const coprocNamedSelect = String.raw`echo banner; coproc NAME select x in a; do [[ "a  b" =~ (a  b) ]]; break; done; wait; false`;
    expect(exit(coprocNamedSelect)).not.toBe(exit(coprocNamedSelect.replace('(a  b)', '(a b)')));
    expect(exit(coprocNamedSelect)).toBe(exit(coprocNamedSelect.replace('; wait', ';   wait')));
    const coprocNamedCase = String.raw`echo banner; coproc NAME case x in x) [[ "a  b" =~ (a  b) ]] ;; esac; wait; false`;
    expect(exit(coprocNamedCase)).not.toBe(exit(coprocNamedCase.replace('(a  b)', '(a b)')));
    expect(exit(coprocNamedCase)).toBe(exit(coprocNamedCase.replace('; wait', ';   wait')));
    const crHash = "echo banner; [[ $'a\r#one' =~ \"$(printf %s a\r#one)\" ]] && echo matched; false";
    expect(exit(crHash)).not.toBe(exit(crHash.replace('printf %s a\r#one', 'printf %s a\r#two')));
    const regexBacktickLeadingComment = "echo banner; [[ abc =~ `# don't\nprintf abc` ]]; test -f /__omc_review_missing__";
    expect(exit(regexBacktickLeadingComment)).toBe(exit(regexBacktickLeadingComment.replace('test -f', 'test  -f')));
    const joinedClosing = 'echo banner; [[ abc =~ abc ]' + bs + '\n' + ']; test -f /__omc_review_missing__';
    expect(exit(joinedClosing)).toBe(exit('echo banner; [[ abc =~ abc ]]; test -f /__omc_review_missing__'));
    expect(exit(joinedClosing)).toBe(exit(joinedClosing.replace('test -f', 'test  -f')));
    const regexDollarScalar = String.raw`echo banner; [[ "a  b" =~ $pattern ]] && echo matched; false`;
    expect(exit(regexDollarScalar)).not.toBe(exit(regexDollarScalar.replace('$pattern', '$other')));
    expect(exit(regexDollarScalar)).toBe(exit(regexDollarScalar.replace(']] && echo', ']]   &&   echo')));
    const regexQuotedDollarScalar = String.raw`echo banner; [[ "a  b" =~ "$pattern" ]] && echo matched; false`;
    expect(exit(regexQuotedDollarScalar)).not.toBe(exit(regexQuotedDollarScalar.replace('$pattern', '$other')));
    expect(exit(regexQuotedDollarScalar)).toBe(exit(regexQuotedDollarScalar.replace(']] && echo', ']]   &&   echo')));
    const regexChildDollar = String.raw`echo banner; [[ x =~ "$(printf '%s' $value)" ]] && echo matched; false`;
    expect(exit(regexChildDollar)).not.toBe(exit(regexChildDollar.replace('$value', '$other')));
    expect(exit(regexChildDollar)).toBe(exit(regexChildDollar.replace(']] && echo', ']]   &&   echo')));
    const regexChildDoubleDollar = String.raw`echo banner; [[ x =~ "$(printf '%s' "$value")" ]] && echo matched; false`;
    expect(exit(regexChildDoubleDollar)).not.toBe(exit(regexChildDoubleDollar.replace('$value', '$other')));
    expect(exit(regexChildDoubleDollar)).toBe(exit(regexChildDoubleDollar.replace(']] && echo', ']]   &&   echo')));
    const regexChildLiteralDollar = String.raw`echo banner; [[ x =~ "$(printf '%s' "$")" ]] && echo matched; false`;
    expect(exit(regexChildLiteralDollar)).toBe(exit(regexChildLiteralDollar.replace(']] && echo', ']]   &&   echo')));
    const continuationBetweenTokens = 'echo banner; echo ' + bs + '\ncase; [[ "a  b" =~ (a  b) ]] && echo matched; false';
    expect(exit(continuationBetweenTokens)).not.toBe(exit(continuationBetweenTokens.replace('(a  b)', '(a b)')));
    expect(exit(continuationBetweenTokens)).toBe(exit(continuationBetweenTokens.replace(']] && echo', ']]   &&   echo')));
    const arrayProcessSub = 'echo banner; a=(<(echo first >&2\necho second >&2)); wait; false';
    expect(exit(arrayProcessSub)).not.toBe(exit(arrayProcessSub.replace('\n', ' ')));
    const conditionalProcessSub = 'echo banner; [[ x == <(echo first\necho second) ]] && echo matched; false';
    expect(exit(conditionalProcessSub)).not.toBe(exit(conditionalProcessSub.replace('\n', ' ')));
    const regexProcessSub = 'echo banner; [[ x =~ <(printf x) ]]; false';
    expect(exit(regexProcessSub)).toBe(exit('echo banner; [[ x =~ <(printf  x) ]]; false'));
    expect(exit(regexProcessSub)).not.toBe(exit('echo banner; [[ y =~ <(printf  x) ]]; false'));
    const regexProcessSubOut = 'echo banner; [[ x =~ >(printf x) ]]; false';
    expect(exit(regexProcessSubOut)).toBe(exit('echo banner; [[ x =~ >(printf  x) ]]; false'));
    const joinedProcessSub = 'echo banner; [[ x == <' + bs + '\n' + '(echo first >&2\necho second >&2) ]]; wait; false';
    expect(exit(joinedProcessSub)).not.toBe(exit(joinedProcessSub.replace('>&2\necho second', '>&2 echo second')));
    const regexChildNestedBacktick = 'echo banner; [[ ")  abc" =~ "' + '$(printf "%s" "' + commentTick + 'printf ")  abc"' + commentTick + '"' + ')' + '"' + ' ]]; test -f /__omc_review_missing__';
    expect(exit(regexChildNestedBacktick)).not.toBe(exit(regexChildNestedBacktick.replace('printf ")  abc"', 'printf ") abc"')));
    expect(exit(regexChildNestedBacktick)).toBe(exit(regexChildNestedBacktick.replace('test -f', 'test  -f')));
    const regexChildUnquotedNestedBacktick = 'echo banner; [[ x =~ "$(printf %s ' + commentTick + "printf 'a  b'" + commentTick + ')" ]] && echo matched; false';
    expect(exit(regexChildUnquotedNestedBacktick)).not.toBe(exit(regexChildUnquotedNestedBacktick.replace("'a  b'", "'a b'")));
    expect(exit(regexChildUnquotedNestedBacktick)).toBe(exit(regexChildUnquotedNestedBacktick.replace('printf %s', 'printf   %s')));
    expect(exit(regexChildUnquotedNestedBacktick)).toBe(exit(regexChildUnquotedNestedBacktick.replace(']] && echo', ']]   &&   echo')));
    const arithNewline = 'echo banner; ((1 +\n2)); false';
    expect(exit(arithNewline)).toBe(exit('echo banner; ((1 + 2)); false'));
    expect(exit('echo banner; [[ 3 =~ "$((1 +\n2))" ]]; false'))
      .toBe(exit('echo banner; [[ 3 =~ "$((1 + 2))" ]]; false'));
    expect(exit('echo banner; a=(@("$((1 +\n2))")); false'))
      .toBe(exit('echo banner; a=(@("$((1 + 2))")); false'));
    expect(exit('echo banner; a=(@("${v:-$((1 +\n2))}")); false'))
      .toBe(exit('echo banner; a=(@("${v:-$((1 + 2))}")); false'));
    expect(exit('echo banner; a=(@("${v:-"$((1 +\n2))"}")); false'))
      .toBe(exit('echo banner; a=(@("${v:-"$((1 + 2))"}")); false'));
    const arithSubstNewline = 'echo $((1 +\n2))';
    expect(exit(arithSubstNewline)).toBe(exit('echo $((1 + 2))'));
    const dollarBracketNewline = 'echo $[1 +\n2]; false';
    expect(exit(dollarBracketNewline)).toBe(exit('echo $[1 + 2]; false'));
    const arithChildNewline = 'echo banner; echo $(( $(printf 1 >&2\nprintf 2) + 1 )); false';
    expect(exit(arithChildNewline)).not.toBe(exit(arithChildNewline.replace('\n', ' ')));
    const arithSubscript = "echo banner; declare -A a=(['foo  bar']=1 ['foo bar']=2); echo $((a[foo  bar])); false";
    expect(exit(arithSubscript)).not.toBe(exit(arithSubscript.replace('a[foo  bar]', 'a[foo bar]')));
    expect(exit(arithSubscript)).toBe(exit(arithSubscript.replace('; false', ';   false')));
    const arithCommandSubscript = "echo banner; declare -A a=(['foo  bar']=1 ['foo bar']=2); ((a[foo  bar]++)); declare -p a; false";
    expect(exit(arithCommandSubscript)).not.toBe(exit(arithCommandSubscript.replace('a[foo  bar]', 'a[foo bar]')));
    expect(exit(arithCommandSubscript)).toBe(exit(arithCommandSubscript.replace('; declare -p', ';   declare -p')));
    const dollarBracketSubscript = "echo banner; declare -A a=(['foo  bar']=1 ['foo bar']=2); echo $[a[foo  bar]]; false";
    expect(exit(dollarBracketSubscript)).not.toBe(exit(dollarBracketSubscript.replace('a[foo  bar]', 'a[foo bar]')));
    expect(exit(dollarBracketSubscript)).toBe(exit(dollarBracketSubscript.replace('; false', ';   false')));
    const nestedArithSubscript = "echo banner; declare -A a=(['foo[  bar']=1 ['foo[ bar']=2); echo $((a[foo[  bar]])); false";
    expect(exit(nestedArithSubscript)).not.toBe(exit(nestedArithSubscript.replace('foo[  bar', 'foo[ bar')));
    expect(exit(nestedArithSubscript)).toBe(exit(nestedArithSubscript.replace('; false', ';   false')));
    const nestedArithCommand = "echo banner; declare -A a=(['foo[  bar']=1 ['foo[ bar']=2); ((a[foo[  bar]]++)); declare -p a; false";
    expect(exit(nestedArithCommand)).not.toBe(exit(nestedArithCommand.replace('foo[  bar', 'foo[ bar')));
    expect(exit(nestedArithCommand)).toBe(exit(nestedArithCommand.replace('; declare -p', ';   declare -p')));
    expect(exit('echo $((a[foo  bar')).toBe(exit('echo $((a[foo bar'));
  });

  it('opens regex frames only for conditional operators, after any command-start context', () => {
    const exit = (command) => errorSeriesKey('Bash', { command }, 'Exit code 1').key;
    // A tilde after `=` in an assignment and a `=~` word in a single-bracket test are not conditional operators.
    expect(exit('DIR=~/proj; test -f /__omc_missing__')).toBe(exit('DIR=~/proj;   test   -f /__omc_missing__'));
    expect(exit('export DIR=~/proj; grep -q foo x')).toBe(exit('export DIR=~/proj;   grep -q foo x'));
    expect(exit('[ a =~ b ]; test -f /__omc_missing__')).toBe(exit('[ a =~   b ]; test   -f /__omc_missing__'));
    // A conditional after a prefix word or a list operator is still a regex operand.
    const commandStarts = [
      "if [[ 'a  b' =~ (a  b) ]]; then echo y; fi; false",
      "if true; then [[ 'a  b' =~ (a  b) ]] && echo y; fi; false",
      "true && [[ 'a  b' =~ (a  b) ]] && echo y; false",
      "! [[ 'a  b' =~ (a  b) ]] && echo y; false",
      "while [[ 'a  b' =~ (a  b) ]]; do echo y; break; done; false",
    ];
    for (const command of commandStarts) {
      expect(exit(command)).not.toBe(exit(command.replace('(a  b)', '(a b)')));
      expect(exit(command)).toBe(exit(command.replace('=~ (', '=~   (')));
    }
  });

  it('tracks bracket expressions in regex operands and keeps the text of an unterminated regex', () => {
    const exit = (command) => errorSeriesKey('Bash', { command }, 'Exit code 1').key;
    // A literal `[` inside a bracket expression does not open another one, so `]]` still ends the operand.
    const literalBracket = '[[ $line =~ ^[[] ]] && rm a';
    expect(exit(literalBracket)).not.toBe(exit(literalBracket.replace('rm a', 'rm b')));
    expect(exit(literalBracket)).toBe(exit(literalBracket.replace(']] && rm', ']]   &&   rm')));
    // A leading `]` (after `[` or `[^`) is a literal member, and `[:` nests only with a class name.
    for (const bracket of ['[^[]', '[a[]', '[]a]', '[^]a]']) {
      const regex = `[[ $line =~ ^${bracket} ]] && rm a`;
      expect(exit(regex)).not.toBe(exit(regex.replace('rm a', 'rm b')));
      expect(exit(regex)).toBe(exit(regex.replace(']] && rm', ']]   &&   rm')));
    }
    // Spaces inside a bracket expression are regex data.
    const spacedBracket = "[[ 'a  b' =~ [a  b] ]] && echo matched; false";
    expect(exit(spacedBracket)).not.toBe(exit(spacedBracket.replace('[a  b]', '[a b]')));
    expect(exit(spacedBracket)).toBe(exit(spacedBracket.replace('=~ [', '=~   [')));
    // An unterminated regex operand (open bracket, no `]]`) keeps its tail in the key.
    expect(exit('[[ $x =~ [ && rm file1')).not.toBe(exit('[[ $x =~ [ && rm file2'));
  });

  it('handles case pattern alternatives and newlines after in', () => {
    const exit = (command) => errorSeriesKey('Bash', { command }, 'Exit code 1').key;
    const alternatives = `test -f "$(case x in x|y) echo 'a  b' ;; esac)"/missing`;
    expect(exit(alternatives))
      .toBe(exit(`test -f "$(case x in x|y)   echo 'a  b' ;; esac)"/missing`));
    expect(exit(alternatives))
      .not.toBe(exit(`test -f "$(case x in x|y) echo 'a b' ;; esac)"/missing`));
    const newlineAfterIn = `test -f "$(case x in\nx) echo 'a  b' ;; esac)"/missing`;
    expect(exit(newlineAfterIn))
      .toBe(exit(`test -f "$(case x in\nx)   echo 'a  b' ;; esac)"/missing`));
    expect(exit(newlineAfterIn))
      .not.toBe(exit(`test -f "$(case x in\nx) echo 'a b' ;; esac)"/missing`));
  });

  it('handles contextual case keywords in compound commands and nested cases', () => {
    const exit = (command) => errorSeriesKey('Bash', { command }, 'Exit code 1').key;
    const compound = `test -f "$(if true; then case x in x) echo 'a  b' ;; esac; fi)"/missing`;
    expect(exit(compound))
      .toBe(exit(`test -f "$(if true; then case x in x)   echo 'a  b' ;; esac; fi)"/missing`));
    expect(exit(compound))
      .not.toBe(exit(`test -f "$(if true; then case x in x) echo 'a b' ;; esac; fi)"/missing`));
    const nested = `test -f "$(case x in x) case y in y) pwd ;; esac ;; esac)"/missing`;
    expect(exit(nested))
      .toBe(exit(`test -f "$(case x in x) case y in y)   pwd ;; esac ;; esac)"/missing`));
    // The last arm can be closed by a plain ; before esac in the body phase.
    const bodyEsac = `test -f "$(case x in x) echo 'a  b'; esac)"/missing`;
    expect(exit(bodyEsac))
      .toBe(exit(`test -f "$(case x in x)   echo 'a  b'; esac)"/missing`));
    expect(exit(bodyEsac))
      .not.toBe(exit(`test -f "$(case x in x) echo 'a b'; esac)"/missing`));
    const rootArm = 'echo banner; case x in x) false ;; esac';
    expect(exit(rootArm)).toBe(exit('echo banner; case x in x)\nfalse ;; esac'));
    expect(exit(rootArm)).toBe(exit('echo banner; case x in x)   false ;; esac'));
    expect(exit(rootArm)).not.toBe(exit('echo banner; case x in x) true ;; esac'));
    const functionHeader = 'echo banner; f () { false; }; f';
    expect(exit(functionHeader)).toBe(exit('echo banner; f ()\n{ false; }; f'));
    const functionKeywordHeader = 'echo banner; function f () { false; }; f';
    expect(exit(functionKeywordHeader)).toBe(exit('echo banner; function f ()\n{ false; }; f'));
    expect(exit(functionKeywordHeader)).not.toBe(exit(functionHeader));
    expect(exit(functionHeader)).not.toBe(exit('echo banner; f () { false; }\nf'));
  });

  it('normalizes continuation newlines after list operators', () => {
    const exit = (command) => errorSeriesKey('Bash', { command }, 'Exit code 1').key;
    expect(exit('true && test -f /missing')).toBe(exit('true &&\ntest -f /missing'));
    expect(exit('false || test -f /missing')).toBe(exit('false ||\ntest -f /missing'));
    expect(exit('echo a | cat')).toBe(exit('echo a |\ncat'));
    expect(exit('echo a |& cat')).toBe(exit('echo a |&\ncat'));
    // A real command separator newline is still preserved.
    expect(exit('true\ntest -f /missing')).not.toBe(exit('true test -f /missing'));
  });

  it('resets case command state on newline tokens', () => {
    const exit = (command) => errorSeriesKey('Bash', { command }, 'Exit code 1').key;
    expect(exit('test -f "$(true\ncase x in x) pwd ;; esac)"/missing'))
      .toBe(exit('test -f "$(true\ncase x in x)   pwd ;; esac)"/missing'));
  });

  it('preserves whitespace inside parameter-expansion operands', () => {
    const exit = (command) => errorSeriesKey('Bash', { command }, 'Exit code 1').key;
    expect(exit("s='a  b'; echo ${s//  /_}")).not.toBe(exit("s='a  b'; echo ${s// /_}"));
    expect(exit("s='a  b'; echo ${s//  /_}")).toBe(exit("s='a  b';   echo   ${s//  /_}"));
    expect(exit("s='a  b'; echo ${s:-  }")).not.toBe(exit("s='a  b'; echo ${s:- }"));
    // Literal braces inside quotes do not nest the expansion.
    expect(exit("echo ${v:-'{'}; test -f /missing")).toBe(exit("echo ${v:-'{'}; test  -f /missing"));
    expect(exit('echo ${v:-"{"}; test -f /missing')).toBe(exit('echo ${v:-"{"}; test  -f /missing'));
    // Nested expansions and quoted operands stay intact.
    expect(exit("echo ${v:-${w:-'{'}}; test -f /missing")).toBe(exit("echo ${v:-${w:-'{'}}; test  -f /missing"));
    const paramCmdsub = "x=${v:-$(printf '%s' '/__omc_missing__}')a  b}; test -f \"$x\"";
    expect(exit(paramCmdsub)).not.toBe(exit(paramCmdsub.replace('a  b', 'a b')));
    expect(exit(paramCmdsub)).toBe(exit(paramCmdsub.replace('; test', ';   test')));
    const quotedParamCmdsub = "x=${v:-\"$(printf '%s' '/__omc_missing__}')a  b\"}; test -f \"$x\"";
    expect(exit(quotedParamCmdsub)).not.toBe(exit(quotedParamCmdsub.replace('a  b', 'a b')));
    expect(exit(quotedParamCmdsub)).toBe(exit(quotedParamCmdsub.replace('; test', ';   test')));
    const quotedNestedParam = 'x=${v:-"${w:-a  b}"}; test -f "$x"';
    expect(exit(quotedNestedParam)).not.toBe(exit(quotedNestedParam.replace('a  b', 'a b')));
    expect(exit(quotedNestedParam)).toBe(exit(quotedNestedParam.replace('; test', ';   test')));
    const paramBacktick = "x=${v:-`printf %s '/__omc_missing__}'`a  b}; test -f \"$x\"";
    expect(exit(paramBacktick)).not.toBe(exit(paramBacktick.replace('a  b', 'a b')));
    expect(exit(paramBacktick)).toBe(exit(paramBacktick.replace('; test', ';   test')));
    const quotedParamBacktick = "x=${v:-\"`printf %s '/__omc_missing__}'`a  b\"}; test -f \"$x\"";
    expect(exit(quotedParamBacktick)).not.toBe(exit(quotedParamBacktick.replace('a  b', 'a b')));
    expect(exit(quotedParamBacktick)).toBe(exit(quotedParamBacktick.replace('; test', ';   test')));
    // An unquoted closing brace inside a backtick operand belongs to the substitution, not the parameter.
    const bareBraceParamBacktick = 'x=${v:-`printf %s /__omc_missing__}`a  b}; test -f "$x"';
    expect(exit(bareBraceParamBacktick)).not.toBe(exit(bareBraceParamBacktick.replace('a  b', 'a b')));
    expect(exit(bareBraceParamBacktick)).toBe(exit(bareBraceParamBacktick.replace('; test', ';   test')));
    expect(exit("echo ${v:-'a  b'}")).not.toBe(exit("echo ${v:-'a b'}"));
    expect(exit('echo ${v:-"a  b"}')).not.toBe(exit('echo ${v:-"a b"}'));
    const escapedQuotedParam = 'x=${v:-"a\\"q\\\\  b"}; test -f "$x"';
    expect(exit(escapedQuotedParam)).not.toBe(exit(escapedQuotedParam.replace('  b', ' b')));
    expect(exit(escapedQuotedParam)).toBe(exit(escapedQuotedParam.replace('; test', ';   test')));
    const paramContinuation = `v=; x="\${v:-"a\\\nb"}"; false`;
    expect(exit(paramContinuation)).toBe(exit('v=; x="${v:-"ab"}"; false'));
    const unquotedParamContinuation = `v=; x=\${v:-a\\\nb}; test -f "$x"`;
    const unquotedParamJoined = 'v=; x=${v:-ab}; test -f "$x"';
    expect(exit(unquotedParamContinuation)).toBe(exit(unquotedParamJoined));
    const unquotedParamContinuationSpaced = `v=; x=\${v:-a\\\nb  c}; test -f "$x"`;
    const unquotedParamJoinedSpaced = 'v=; x=${v:-ab  c}; test -f "$x"';
    expect(exit(unquotedParamContinuationSpaced)).toBe(exit(unquotedParamJoinedSpaced));
    expect(exit(unquotedParamJoinedSpaced)).not.toBe(exit('v=; x=${v:-ab c}; test -f "$x"'));
    // Escaped quotes and braces inside the operand are retained, including at EOF.
    expect(exit("echo ${v:-\\'}; test -f /missing")).toBe(exit("echo ${v:-\\'}; test  -f /missing"));
    expect(exit('echo ${v:-\\}}; test -f /missing')).toBe(exit('echo ${v:-\\}}; test  -f /missing'));
    expect(exit('echo ${v:-\\') ).not.toBe(exit('echo ${v:-'));
    // ANSI-C strings inside the operand have their own escape handling.
    expect(exit("echo ${v:-$'can\\'t'}; test -f /missing")).toBe(exit("echo ${v:-$'can\\'t'}; test  -f /missing"));
    expect(exit("echo ${v:-$'can\\'t'}")).not.toBe(exit("echo ${v:-$'cant'}"));
    // Pattern operands keep single-quote semantics with quoted and escaped array subscripts.
    const quotedSubscriptPattern = "v='$(printf foo  bar)'; echo banner; printf '<%s>\\n' ${arr['k']#'$(printf foo  bar)'}; false";
    expect(exit(quotedSubscriptPattern)).not.toBe(exit(quotedSubscriptPattern.replace("#'$(printf foo  bar)'", "#'$(printf foo bar)'")));
    expect(exit(quotedSubscriptPattern)).toBe(exit(quotedSubscriptPattern.replace('; false', ';   false')));
    const doubleQuotedSubscriptPattern = "v='$(printf foo  bar)'; echo banner; printf '<%s>\\n' ${arr[\"k\"]#'$(printf foo  bar)'}; false";
    expect(exit(doubleQuotedSubscriptPattern)).not.toBe(exit(doubleQuotedSubscriptPattern.replace("#'$(printf foo  bar)'", "#'$(printf foo bar)'")));
    expect(exit(doubleQuotedSubscriptPattern)).toBe(exit(doubleQuotedSubscriptPattern.replace('; false', ';   false')));
    const escapedSubscriptPattern = "v='$(printf foo  bar)'; echo banner; printf '<%s>\\n' ${arr[a\\'b]#'$(printf foo  bar)'}; false";
    expect(exit(escapedSubscriptPattern)).not.toBe(exit(escapedSubscriptPattern.replace("#'$(printf foo  bar)'", "#'$(printf foo bar)'")));
    expect(exit(escapedSubscriptPattern)).toBe(exit(escapedSubscriptPattern.replace('; false', ';   false')));
    const escapedDoubleSubscriptPattern = "v='$(printf foo  bar)'; echo banner; printf '<%s>\\n' ${arr[\"a\\\"b\"]#'$(printf foo  bar)'}; false";
    expect(exit(escapedDoubleSubscriptPattern)).not.toBe(exit(escapedDoubleSubscriptPattern.replace("#'$(printf foo  bar)'", "#'$(printf foo bar)'")));
    expect(exit(escapedDoubleSubscriptPattern)).toBe(exit(escapedDoubleSubscriptPattern.replace('; false', ';   false')));
    const subscriptPatternChild = "v='$(printf foo  bar)'; echo banner; printf '<%s>\\n' ${arr[\"k\"]#$(printf foo  bar)}; false";
    expect(exit(subscriptPatternChild)).toBe(exit(subscriptPatternChild.replace('#$(printf foo  bar)', '#$(printf foo   bar)')));
    expect(exit(subscriptPatternChild)).not.toBe(exit(subscriptPatternChild.replace('#$(printf foo  bar)', '#$(printf foo  baz)')));
    // Enclosing double quotes must not bypass pattern-operand quote sensitivity for subscript patterns.
    const dqQuotedSubscriptPattern = "v='$(printf foo  bar)'; echo banner; printf '<%s>\\n' \"${arr['k']#'$(printf foo  bar)'}\"; false";
    expect(exit(dqQuotedSubscriptPattern)).not.toBe(exit(dqQuotedSubscriptPattern.replace("#'$(printf foo  bar)'", "#'$(printf foo bar)'")));
    expect(exit(dqQuotedSubscriptPattern)).toBe(exit(dqQuotedSubscriptPattern.replace('; false', ';   false')));
    const dqDoubleQuotedSubscriptPattern = "v='$(printf foo  bar)'; echo banner; printf '<%s>\\n' \"${arr[\"k\"]#'$(printf foo  bar)'}\"; false";
    expect(exit(dqDoubleQuotedSubscriptPattern)).not.toBe(exit(dqDoubleQuotedSubscriptPattern.replace("#'$(printf foo  bar)'", "#'$(printf foo bar)'")));
    expect(exit(dqDoubleQuotedSubscriptPattern)).toBe(exit(dqDoubleQuotedSubscriptPattern.replace('; false', ';   false')));
    const dqEscapedSubscriptPattern = "v='$(printf foo  bar)'; echo banner; printf '<%s>\\n' \"${arr[a\\'b]#'$(printf foo  bar)'}\"; false";
    expect(exit(dqEscapedSubscriptPattern)).not.toBe(exit(dqEscapedSubscriptPattern.replace("#'$(printf foo  bar)'", "#'$(printf foo bar)'")));
    expect(exit(dqEscapedSubscriptPattern)).toBe(exit(dqEscapedSubscriptPattern.replace('; false', ';   false')));
    const dqSubscriptPatternChild = "v='$(printf foo  bar)'; echo banner; printf '<%s>\\n' \"${arr['k']#$(printf foo  bar)}\"; false";
    expect(exit(dqSubscriptPatternChild)).toBe(exit(dqSubscriptPatternChild.replace('#$(printf foo  bar)', '#$(printf foo   bar)')));
    expect(exit(dqSubscriptPatternChild)).not.toBe(exit(dqSubscriptPatternChild.replace('#$(printf foo  bar)', '#$(printf foo  baz)')));
    const lookupSubscriptPattern = "declare -A a=(['$(printf foo  bar)']=x); echo banner; echo \"${a['$(printf foo  bar)']:-missing}\"; false";
    expect(exit(lookupSubscriptPattern)).not.toBe(exit(lookupSubscriptPattern.replace("['$(printf foo  bar)']:-", "['$(printf foo bar)']:-")));
    expect(exit(lookupSubscriptPattern)).toBe(exit(lookupSubscriptPattern.replace('; false', ';   false')));
    const lookupSubstSubscript = "declare -A a=([']$(printf foo  bar)']=x); echo banner; echo \"${a[$(printf ])'$(printf foo  bar)']:-missing}\"; false";
    expect(exit(lookupSubstSubscript)).not.toBe(exit(lookupSubstSubscript.replace("$(printf ])'$(printf foo  bar)'", "$(printf ])'$(printf foo bar)'")));
    expect(exit(lookupSubstSubscript)).toBe(exit(lookupSubstSubscript.replace('; false', ';   false')));
    const lookupSubscriptAnsi = "declare -A a=([$'$(printf foo  bar)']=x); echo banner; echo \"${a[$'$(printf foo  bar)']:-missing}\"; false";
    expect(exit(lookupSubscriptAnsi)).not.toBe(exit(lookupSubscriptAnsi.replace("$'$(printf foo  bar)'", "$'$(printf foo bar)'")));
    const lookupSubscriptAnsiEscaped = "declare -A a=([$'can\\'t']=x); echo banner; echo ${a[$'can\\'t']:-missing}; false";
    expect(exit(lookupSubscriptAnsiEscaped)).not.toBe(exit(lookupSubscriptAnsiEscaped.replace("$'can\\'t']:-missing", "$'can\\'x']:-missing")));
    expect(exit(lookupSubscriptAnsiEscaped)).toBe(exit(lookupSubscriptAnsiEscaped.replace('; false', ';   false')));
    const lookupSubscriptAnsiBackslash = "declare -A a=([$'back\\\\slash']=x); echo banner; echo ${a[$'back\\\\slash']:-missing}; false";
    expect(exit(lookupSubscriptAnsiBackslash)).not.toBe(exit(lookupSubscriptAnsiBackslash.replace("$'back\\\\slash']:-missing", "$'back\\\\other']:-missing")));
    expect(exit(lookupSubscriptAnsiBackslash)).toBe(exit(lookupSubscriptAnsiBackslash.replace('; false', ';   false')));
    const lookupDoubleQuotedSubstitution = "echo banner; declare -A a=(['x]x$(printf foo  bar)']=x); echo \"${a[\"$(printf \"%s\" \"x]x\")\"'$(printf foo  bar)']:-missing}\"; false";
    expect(exit(lookupDoubleQuotedSubstitution)).not.toBe(exit(lookupDoubleQuotedSubstitution.replace("'$(printf foo  bar)'", "'$(printf foo bar)'")));
    expect(exit(lookupDoubleQuotedSubstitution)).toBe(exit(lookupDoubleQuotedSubstitution.replace('; false', ';   false')));
    const commentInSubscriptChild = "echo banner; declare -A a=([$(printf x # ) ]\n)  key]=x); declare -p a; false";
    expect(exit(commentInSubscriptChild)).not.toBe(exit(commentInSubscriptChild.replace(')  key]=', ') key]=')));
    expect(exit(commentInSubscriptChild)).toBe(exit(commentInSubscriptChild.replace('; declare -p', ';   declare -p')));
    const caseArmInSubscriptChild = 'echo banner; declare -A a=(["$(case x in x) printf "%s" "]" ;; esac)"  key]=x); declare -p a; false';
    expect(exit(caseArmInSubscriptChild)).not.toBe(exit(caseArmInSubscriptChild.replace('"  key]=', '" key]=')));
    expect(exit(caseArmInSubscriptChild)).toBe(exit(caseArmInSubscriptChild.replace('; declare -p', ';   declare -p')));
    const heredocInSubscriptChild = "echo banner; declare -A a; a[\"$(cat <<'E'\n)\nE\n)\"  key]=x; declare -p a; false";
    expect(exit(heredocInSubscriptChild)).not.toBe(exit(heredocInSubscriptChild.replace('"  key]=', '" key]=')));
    expect(exit(heredocInSubscriptChild)).toBe(exit(heredocInSubscriptChild.replace('; declare -p', ';   declare -p')));
    const heredocCloserInSubscript = "echo banner; declare -A a=([\"$(cat <<'E)\"]'\nbody\nE)\"]\n)\"  key]=x); declare -p a; false";
    expect(exit(heredocCloserInSubscript)).not.toBe(exit(heredocCloserInSubscript.replace('"  key]=', '" key]=')));
    expect(exit(heredocCloserInSubscript)).toBe(exit(heredocCloserInSubscript.replace('; declare -p', ';   declare -p')));
    const paddedSubscriptChild = 'echo banner; declare -A a=(["$( case x in x) printf "%s" "]" ;; esac)"  key]=x); declare -p a; false';
    expect(exit(paddedSubscriptChild)).not.toBe(exit(paddedSubscriptChild.replace('"  key]=', '" key]=')));
    expect(exit(paddedSubscriptChild)).toBe(exit(paddedSubscriptChild.replace('; declare -p', ';   declare -p')));
    const truncatedLookupSubstitutions = [
      ['echo ${a[$(printf foo', 'echo ${a[$(printf baz'],
      ['echo ${a[${x:-foo', 'echo ${a[${x:-baz'],
      ['echo ${a[`printf foo', 'echo ${a[`printf baz'],
    ];
    for (const [first, second] of truncatedLookupSubstitutions) {
      expect(exit(first)).not.toBe(exit(second));
    }
    const nestedPatternValue = "v='$(printf foo  bar)'; unset w; echo banner; printf '<%s>\\n' \"${v#${w:-'$(printf foo  bar)'}}\"; false";
    expect(exit(nestedPatternValue)).not.toBe(exit(nestedPatternValue.replace("w:-'$(printf foo  bar)'", "w:-'$(printf foo bar)'")));
    expect(exit(nestedPatternValue)).toBe(exit(nestedPatternValue.replace('; false', ';   false')));
    const nestedSubscriptParam = "declare -A a=([x]=y); echo banner; echo \"${a[${w:-'x'}]}\"; false";
    expect(exit(nestedSubscriptParam)).toBe(exit(nestedSubscriptParam.replace('; false', ';   false')));
    const explicitlyQuotedNestedPattern = `v="'abc'"; unset w; echo banner; printf '<%s>\\n' "\${v#"\${w:-'$(printf abc)'}"}"; false`;
    expect(exit(explicitlyQuotedNestedPattern)).toBe(exit(explicitlyQuotedNestedPattern.replace('printf abc', 'printf  abc')));
    // Length, indirect, numeric and special-parameter pattern forms keep the same operand rules.
    const paramLength = 'v=abc; echo banner; echo ${#v}; test -f /missing';
    expect(exit(paramLength)).toBe(exit(paramLength.replace('; test -f', ';   test -f')));
    const paramIndirect = 'v=x; echo banner; echo ${!v}; test -f /missing';
    expect(exit(paramIndirect)).toBe(exit(paramIndirect.replace('; test -f', ';   test -f')));
    const numericParamPattern = "echo banner; printf '<%s>\\n' ${10#'$(printf foo  bar)'}; false";
    expect(exit(numericParamPattern)).not.toBe(exit(numericParamPattern.replace("#'$(printf foo  bar)'", "#'$(printf foo bar)'")));
    const specialParamPattern = "echo banner; printf '<%s>\\n' ${@%'$(printf foo  bar)'}; false";
    expect(exit(specialParamPattern)).not.toBe(exit(specialParamPattern.replace("%'$(printf foo  bar)'", "%'$(printf foo bar)'")));
    for (const op of ['%', '/', '^', ',']) {
      const command = "echo banner; printf '<%s>\\n' ${v" + op + "'$(printf foo  bar)'}; false";
      expect(exit(command)).not.toBe(exit(command.replace(op + "'$(printf foo  bar)'", op + "'$(printf foo bar)'")));
      expect(exit(command)).toBe(exit(command.replace('; false', ';   false')));
    }
    expect(exit('echo ${')).not.toBe(exit('echo ${a'));
    expect(exit("echo ${arr['unterminated")).not.toBe(exit("echo ${arr['different"));
    expect(exit('echo ${arr["unterminated')).not.toBe(exit('echo ${arr["different'));
    expect(exit('echo ${arr[a\\ b')).not.toBe(exit('echo ${arr[a\\ c'));
    const continuedParamPattern = "v='$(printf foo  bar)'; echo banner; printf '<%s>\\n' \"${v\\\n#'$(printf foo  bar)'}\"; false";
    expect(exit(continuedParamPattern)).not.toBe(exit(continuedParamPattern.replace("#'$(printf foo  bar)'", "#'$(printf foo bar)'")));
    expect(exit(continuedParamPattern)).toBe(exit(continuedParamPattern.replace('; false', ';   false')));
    const continuedParamPrefixPattern = "echo banner; echo ${#\\\n#'$(printf foo  bar)'}; false";
    expect(exit(continuedParamPrefixPattern)).toBe(exit('echo banner; echo ${##\'$(printf foo  bar)\'}; false'));
    expect(exit(continuedParamPrefixPattern)).not.toBe(exit(continuedParamPrefixPattern.replace("#'$(printf foo  bar)'", "#'$(printf foo bar)'")));
    expect(exit(continuedParamPrefixPattern)).toBe(exit(continuedParamPrefixPattern.replace('; false', ';   false')));
    const quotedParamAnsiChild = "unset v; echo banner; echo \"${v:-$'$(printf abc)'}\"; false";
    expect(exit(quotedParamAnsiChild)).toBe(exit(quotedParamAnsiChild.replace('printf abc', 'printf  abc')));
    expect(exit(quotedParamAnsiChild)).not.toBe(exit(quotedParamAnsiChild.replace('printf abc', 'printf abd')));
    const quotedParamAnsiPattern = "v='abc'; echo banner; printf '<%s>\\n' \"${v#$'a'}\"; false";
    expect(exit(quotedParamAnsiPattern)).not.toBe(exit(quotedParamAnsiPattern.replace("$'a'", "$'b'")));
    const unquotedParamProcessSub = 'unset v; echo banner; cat ${v:-<(printf x)}; false';
    expect(exit(unquotedParamProcessSub)).toBe(exit('unset v; echo banner; cat ${v:-<(printf  x)}; false'));
    expect(exit(unquotedParamProcessSub)).not.toBe(exit('unset v; echo banner; cat ${v:-<(printf y)}; false'));
    const unquotedParamProcessSubOut = 'unset v; echo banner; echo ${v:->(printf x)}; false';
    expect(exit(unquotedParamProcessSubOut)).toBe(exit('unset v; echo banner; echo ${v:->(printf  x)}; false'));
    const quotedParamProcessSub = 'unset v; echo banner; cat "${v:-<(printf x)}"; false';
    expect(exit(quotedParamProcessSub)).not.toBe(exit('unset v; echo banner; cat "${v:-<(printf  x)}"; false'));
    const globParamProcessSub = 'unset v; echo banner; [[ x == @(${v:-<(printf x)}) ]]; false';
    expect(exit(globParamProcessSub)).toBe(exit('unset v; echo banner; [[ x == @(${v:-<(printf  x)}) ]]; false'));
    expect(exit(globParamProcessSub)).not.toBe(exit('unset v; echo banner; [[ x == @(${v:-<(printf y)}) ]]; false'));
    const globParamProcessSubOut = 'unset v; echo banner; [[ x == @(${v:->(printf x)}) ]]; false';
    expect(exit(globParamProcessSubOut)).toBe(exit('unset v; echo banner; [[ x == @(${v:->(printf  x)}) ]]; false'));
    const globQuotedParamProcessSub = 'unset v; echo banner; [[ x == @(${v:-"<(printf x)"}) ]]; false';
    expect(exit(globQuotedParamProcessSub)).not.toBe(exit('unset v; echo banner; [[ x == @(${v:-"<(printf  x)"}) ]]; false'));
  });

  it('normalizes many arithmetic commands without scanning every span per newline', () => {
    const command = `${'((1))\n'.repeat(25000)}false`;
    const started = Date.now();
    const result = errorSeriesKey('Bash', { command }, 'Exit code 1');
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result.key).toMatch(/^[0-9a-f]{16}$/);
  });

  it('does not rescan every assignment subscript for comments in a glob substitution', () => {
    const elements = Array.from({ length: 18000 }, (_, i) => `[${i}]=x`).join(' ');
    const comments = Array.from({ length: 18000 }, (_, i) => `# c${i}`).join('\n');
    const command = `a=(${elements}); x=@($(# start\n${comments}\nprintf done))`;
    const started = Date.now();
    const result = errorSeriesKey('Bash', { command }, 'Exit code 1');
    expect(Date.now() - started).toBeLessThan(1500);
    expect(result.key).toMatch(/^[0-9a-f]{16}$/);
  });

  it('normalizes leading and trailing whitespace inside unquoted substitutions', () => {
    const exit = (command) => errorSeriesKey('Bash', { command }, 'Exit code 1').key;
    expect(exit('test -f $(pwd)/missing')).toBe(exit('test -f $( pwd)/missing'));
    expect(exit('test -f $(pwd)/missing')).toBe(exit('test -f $(  pwd  )/missing'));
    expect(exit('echo $( pwd )')).toBe(exit('echo $(pwd)'));
    // Padding newlines inside a substitution are not part of its command.
    expect(exit('test -f "$(pwd)"/missing')).toBe(exit('test -f "$(\n pwd\n)"/missing'));
    expect(exit('echo $(\n pwd\n)')).toBe(exit('echo $(pwd)'));
    // Whitespace between words inside the substitution still separates them.
    expect(exit('echo $(ls  -a)')).toBe(exit('echo $(ls -a)'));
    expect(exit('echo $(ls -a)')).not.toBe(exit('echo $(ls -la)'));
  });

  it('matches inner parentheses before leaving a substitution', () => {
    const exit = (command) => errorSeriesKey('Bash', { command }, 'Exit code 1').key;
    expect(exit('test -f "$( (pwd) )"/missing')).toBe(exit('test -f "$( (pwd))"/missing'));
    expect(exit('test -f "$( (pwd ) )"/missing')).toBe(exit('test -f "$( (pwd))"/missing'));
    expect(exit('test -f "$( ( pwd))"/missing')).toBe(exit('test -f "$( (pwd))"/missing'));
    expect(exit('echo $( (echo a) )')).toBe(exit('echo $( (echo a))'));
    // A comment can start right after a subshell opener.
    const subshellComment = "test -f \"$( (# doesn't\npwd))\"/missing";
    expect(exit(subshellComment)).toBe(exit("test -f \"$( (# doesn't\n   pwd))\"/missing"));
    // The space between $( and a subshell group distinguishes it from $(( arithmetic.
    expect(exit('test -f "$( (pwd))"/__omc_missing__'))
      .not.toBe(exit('test -f "$((pwd))"/__omc_missing__'));
    // A newline before the inner group is a separator too, not arithmetic padding.
    expect(exit('unset pwd; test -f "$(\n(pwd))"/__omc_missing_91ff__'))
      .not.toBe(exit('unset pwd; test -f "$((pwd))"/__omc_missing_91ff__'));
    expect(exit('unset pwd; test -f "$(\n(pwd))"/__omc_missing_91ff__'))
      .not.toBe(exit('unset pwd; test -f "$( (pwd))"/__omc_missing_91ff__'));
  });

  it('preserves command-separator newlines while normalizing line layout', () => {
    const exit = (command) => errorSeriesKey('Bash', { command }, 'Exit code 1').key;
    const multiline = "printf '%s\\n' one\nprintf '%s\\n' two; false";
    const oneline = "printf '%s\\n' one printf '%s\\n' two; false";
    expect(exit(multiline)).not.toBe(exit(oneline));
    // Indentation and blank lines around command separators do not split a series.
    expect(exit('echo one\n  echo two')).toBe(exit('echo one\necho two'));
    expect(exit('echo one\n\necho two')).toBe(exit('echo one\necho two'));
    // Terminal separator newlines (LF and CRLF) are not part of the command.
    expect(exit('test -f /missing\n')).toBe(exit('test -f /missing'));
    expect(exit('test -f /missing\n\n')).toBe(exit('test -f /missing'));
    // Padding newlines inside an ordinary subshell normalize like blanks, while a newline
    // between its commands still separates them.
    expect(exit('echo banner; (\nfalse\n)')).toBe(exit('echo banner; ( false )'));
    expect(exit('echo banner; ( echo one\necho two )')).not.toBe(exit('echo banner; ( echo one echo two )'));
    // Padding newlines after compound-command openers normalize too.
    expect(exit('echo banner; {\nfalse; }')).toBe(exit('echo banner; { false; }'));
    expect(exit('echo banner; if\ntrue; then\nfalse; fi')).toBe(exit('echo banner; if true; then false; fi'));
    expect(exit('echo banner; { echo one\nfalse; }')).not.toBe(exit('echo banner; { echo one false; }'));
    // In Bash an unescaped CR before LF is data, not part of a line ending.
    expect(exit('x=foo\r\n')).not.toBe(exit('x=foo\n'));
    expect(exit('test -f /missing\r\n')).not.toBe(exit('test -f /missing'));
    // Bash blanks are space and tab; NBSP, vertical tab and form feed stay word data.
    expect(exit('test -f /__omc_missing__\u00a0')).not.toBe(exit('test -f /__omc_missing__'));
    expect(exit('test -f /__omc_missing__\u000b')).not.toBe(exit('test -f /__omc_missing__'));
    expect(exit('test -f /__omc_missing__\u000c')).not.toBe(exit('test -f /__omc_missing__'));
  });

  it('treats Bash backtick substitutions as their own shell context', () => {
    const exit = (command) => errorSeriesKey('Bash', { command }, 'Exit code 1').key;
    expect(exit('test -f "`pwd`"/missing')).toBe(exit('test -f "`pwd `"/missing'));
    expect(exit('test -f `pwd`/missing')).toBe(exit('test -f `pwd `/missing'));
    expect(exit('echo "`pwd`"')).toBe(exit('echo "`pwd `"'));
    // An unquoted opening backtick still has the argument separator before it.
    expect(exit('grep -q -- absent `printf /dev/null` </dev/null'))
      .not.toBe(exit('grep -q -- absent`printf /dev/null` </dev/null'));
    // Case delimiters inside a backtick use backtick-local offsets in the tokenizer.
    expect(exit('test -f "`echo "$(case x in x) pwd ;; esac)"`"/missing'))
      .toBe(exit('test -f "`echo "$(case x in x)   pwd ;; esac)"`"/missing'));
    // A comment inside backticks ends at the closing backtick, not past it.
    const backtickComment = 'echo `echo banner # comment`; test -f /__omc_missing_one__';
    expect(exit(backtickComment)).not.toBe(exit('echo `echo banner # comment`; test -f /__omc_missing_two__'));
    expect(exit(backtickComment)).toBe(exit('echo `echo banner # comment`;   test -f /__omc_missing_one__'));
    // Escaped backticks and backslashes inside the comment still skip cleanly.
    const escapedBacktickComment = 'echo `echo banner # comment \\` still comment`; test -f /__omc_missing_one__';
    expect(exit(escapedBacktickComment)).not.toBe(exit('echo `echo banner # comment \\` still comment`; test -f /__omc_missing_two__'));
    expect(exit(escapedBacktickComment)).toBe(exit('echo `echo banner # comment \\` still comment`;   test -f /__omc_missing_one__'));
    const escapedSlashComment = 'echo `echo banner # comment \\\\`; test -f /__omc_missing_one__';
    expect(exit(escapedSlashComment)).not.toBe(exit('echo `echo banner # comment \\\\`; test -f /__omc_missing_two__'));
    expect(exit(escapedSlashComment)).toBe(exit('echo `echo banner # comment \\\\`;   test -f /__omc_missing_one__'));
    // Escapes before the case delimiter shift backtick-local offsets.
    const escaped = "test -f \"`echo \\\\ \\$x \"$(case x in x) echo 'a  b' ;; esac)\"`\"/missing";
    expect(exit(escaped)).toBe(exit(escaped.replace('x) echo', 'x)   echo')));
    expect(exit(escaped)).not.toBe(exit(escaped.replace("'a  b'", "'a b'")));
    const nestedBacktick = "test -f \"`echo \\`echo true\\` \"$(case x in x) pwd ;; esac)\"`\"/missing";
    expect(exit(nestedBacktick)).toBe(exit(nestedBacktick.replace('x) pwd', 'x)   pwd')));
    // Backtick children are unescaped before their quote contexts are tracked.
    const escapedDollarBacktick = 'x=`printf "%s" "\\$(printf "/__omc_missing__a  b")"`; test -f "$x"';
    expect(exit(escapedDollarBacktick)).not.toBe(exit(escapedDollarBacktick.replace('a  b', 'a b')));
    expect(exit(escapedDollarBacktick)).toBe(exit(escapedDollarBacktick.replace('; test', ';   test')));
    const backslash = '\\';
    const nestedBacktickDollar = 'echo banner; echo "`echo "' + backslash + '`echo "' + backslash.repeat(3) + '$(echo "a  b")' + '"' + backslash + '`"`"; false';
    expect(exit(nestedBacktickDollar)).not.toBe(exit(nestedBacktickDollar.replace('a  b', 'a b')));
    const quotedBacktickQuote = 'echo "`echo ' + backslash + '"a  b"' + backslash + '`"';
    expect(exit(quotedBacktickQuote)).not.toBe(exit(quotedBacktickQuote.replace('a  b', 'a b')));
    // A backslash-LF joined substitution opener is parsed before quote frames.
    const joinedSubstitution = 'x="$\\\n(printf "%s" "/__omc_missing__a  b")"; test -f "$x"';
    expect(exit(joinedSubstitution)).toBe(exit('x="$(printf "%s" "/__omc_missing__a  b")"; test -f "$x"'));
    expect(exit(joinedSubstitution)).not.toBe(exit(joinedSubstitution.replace('a  b', 'a b')));
    expect(exit(joinedSubstitution)).toBe(exit(joinedSubstitution.replace('; test', ';   test')));
  });

  it('ignores shell comments when tracking quotes', () => {
    const exit = (command) => errorSeriesKey('Bash', { command }, 'Exit code 1').key;
    expect(exit("# the file doesn't exist\ntest -f /missing")).toBe(exit('test -f /missing'));
    expect(exit("# the file doesn't exist\ntest -f /missing")).toBe(exit("# the file doesn't exist\ntest  -f /missing"));
    expect(exit("test -f /missing # don't\n")).toBe(exit('test -f /missing'));
    // A hash inside a word, including after an escaped space, is not a comment.
    expect(exit('echo foo#bar')).not.toBe(exit('echo foo'));
    expect(exit('test -f /__omc_missing__\\ #one')).not.toBe(exit('test -f /__omc_missing__\\ #two'));
  });

  it('keeps heredoc bodies out of shell-whitespace normalization', () => {
    const exit = (command) => errorSeriesKey('Bash', { command }, 'Exit code 1').key;
    const kept = "python3 - <<'PY'\nif False:\n    raise ValueError('first')\nraise ValueError('last')\nPY";
    const dedented = "python3 - <<'PY'\nif False:\nraise ValueError('first')\nraise ValueError('last')\nPY";
    expect(exit(kept)).not.toBe(exit(dedented));
    expect(exit("python3 - <<'PY'\n    print('indented')\nPY")).not.toBe(exit("python3 - <<'PY'\nprint('indented')\nPY"));
    // Whitespace outside the heredoc is still collapsed.
    expect(exit("python3   -  <<'PY'\n    print('indented')\nPY")).toBe(exit("python3 - <<'PY'\n    print('indented')\nPY"));
    // Heredocs inside backtick child tokenizers keep their bodies too.
    const backtickKept = "echo `python3 - <<'PY'\nif False:\n    raise ValueError('first')\nraise ValueError('last')\nPY\n`";
    const backtickDedented = "echo `python3 - <<'PY'\nif False:\nraise ValueError('first')\nraise ValueError('last')\nPY\n`";
    expect(exit(backtickKept)).not.toBe(exit(backtickDedented));
    const openHeredoc = "echo banner; cat <<'EOF'; false\na\n";
    expect(exit(openHeredoc)).not.toBe(exit(openHeredoc + '\n'));
    expect(exit(openHeredoc)).toBe(exit(openHeredoc.replace('echo banner;', 'echo   banner;')));
    const unquotedHeredocSub = "echo banner; cat <<EOF\n$(printf x)\nEOF\nfalse";
    expect(exit(unquotedHeredocSub)).toBe(exit("echo banner; cat <<EOF\n$(printf  x)\nEOF\nfalse"));
    expect(exit(unquotedHeredocSub)).not.toBe(exit("echo banner; cat <<EOF\n$(printf y)\nEOF\nfalse"));
    const unquotedHeredocBacktick = "echo banner; cat <<EOF\n`printf x`\nEOF\nfalse";
    expect(exit(unquotedHeredocBacktick)).toBe(exit("echo banner; cat <<EOF\n`printf  x`\nEOF\nfalse"));
    const unquotedHeredocArith = "echo banner; cat <<EOF\n$((1 + 2))\nEOF\nfalse";
    expect(exit(unquotedHeredocArith)).toBe(exit("echo banner; cat <<EOF\n$((1  +  2))\nEOF\nfalse"));
    const unquotedHeredocEscaped = "echo banner; cat <<EOF\n\\$(printf x)\nEOF\nfalse";
    expect(exit(unquotedHeredocEscaped)).not.toBe(exit("echo banner; cat <<EOF\n\\$(printf  x)\nEOF\nfalse"));
    const unquotedHeredocLiteral = "echo banner; cat <<EOF\n  a  b\nEOF\nfalse";
    expect(exit(unquotedHeredocLiteral)).not.toBe(exit("echo banner; cat <<EOF\n a b\nEOF\nfalse"));
    const unquotedHeredocUnclosed = "echo banner; cat <<EOF\n$(printf foo\nEOF\nfalse";
    expect(exit(unquotedHeredocUnclosed)).not.toBe(exit("echo banner; cat <<EOF\n$(printf foobar\nEOF\nfalse"));
    const quotedHeredocSub = "echo banner; cat <<'EOF'\n$(printf x)\nEOF\nfalse";
    expect(exit(quotedHeredocSub)).not.toBe(exit("echo banner; cat <<'EOF'\n$(printf  x)\nEOF\nfalse"));
    const unquotedHeredocContinuation = 'echo banner; cat <<EOF\nab\\\ncd\nEOF\nfalse';
    expect(exit(unquotedHeredocContinuation)).toBe(exit('echo banner; cat <<EOF\nabcd\nEOF\nfalse'));
    const unquotedHeredocJoined = 'echo banner; cat <<EOF\n$\\\n(printf foo  bar)\nEOF\nfalse';
    expect(exit(unquotedHeredocJoined)).toBe(exit('echo banner; cat <<EOF\n$(printf foo bar)\nEOF\nfalse'));
    const quotedHeredocContinuation = "echo banner; cat <<'EOF'\nab\\\ncd\nEOF\nfalse";
    expect(exit(quotedHeredocContinuation)).not.toBe(exit("echo banner; cat <<'EOF'\nabcd\nEOF\nfalse"));
    const backtickHeredocEscaped = 'echo banner; printf "%s\\n" "`cat <<EOF\n\\\\$(printf foo  bar)\nEOF\n`"; false';
    expect(exit(backtickHeredocEscaped)).not.toBe(exit(backtickHeredocEscaped.replace('foo  bar', 'foo bar')));
    const backtickHeredocExec = 'echo banner; printf "%s\\n" "`cat <<EOF\n$(printf foo  bar)\nEOF\n`"; false';
    expect(exit(backtickHeredocExec)).toBe(exit(backtickHeredocExec.replace('foo  bar', 'foo bar')));
    const heredocPatternLiteral = "echo banner; v='$(printf foo  bar)x'; cat <<EOF\n${v#'$(printf foo  bar)'}\nEOF\nfalse";
    expect(exit(heredocPatternLiteral)).not.toBe(exit(heredocPatternLiteral.replace("#'$(printf foo  bar)'", "#'$(printf foo bar)'")));
    const heredocValueNormalized = "echo banner; v='$(printf foo  bar)x'; cat <<EOF\n${v:-$(printf foo  bar)}\nEOF\nfalse";
    expect(exit(heredocValueNormalized)).toBe(exit(heredocValueNormalized.replace(':-$(printf foo  bar)', ':-$(printf foo bar)')));
    const backtickHeredocInner = 'echo banner; printf "%s\\n" "`cat <<EOF\n\\$(printf "%s" "\\\\$(printf foo  bar)")\nEOF\n`"; false';
    expect(exit(backtickHeredocInner)).not.toBe(exit(backtickHeredocInner.replace('foo  bar', 'foo bar')));
    const ambiguousHeredoc = 'echo banner; cat <<EOF\nab\\\nEOF\nfoo  bar\nEOF\nfalse';
    expect(exit(ambiguousHeredoc)).not.toBe(exit(ambiguousHeredoc.replace('foo  bar', 'foo bar')));
    expect(exit(ambiguousHeredoc)).toBe(exit(ambiguousHeredoc.replace('echo banner;', 'echo   banner;')));
    const ambiguousStripHeredoc = 'echo banner; cat <<-EOF\nab\\\n\tEOF\nfoo  bar\n\tEOF\nfalse';
    expect(exit(ambiguousStripHeredoc)).not.toBe(exit(ambiguousStripHeredoc.replace('foo  bar', 'foo bar')));
    const heredocParamProcSub = 'echo banner; unset v; cat <<EOF\n${v:-<(printf x)}\nEOF\nfalse';
    expect(exit(heredocParamProcSub)).not.toBe(exit(heredocParamProcSub.replace('printf x', 'printf  x')));
    const heredocCaseArm = 'echo banner; cat <<EOF\n$(case x in x) printf "%s" \'$(printf foo  bar)\' ;; esac)\nEOF\nfalse';
    expect(exit(heredocCaseArm)).not.toBe(exit(heredocCaseArm.replace('foo  bar', 'foo bar')));
    const heredocCaseExec = 'echo banner; cat <<EOF\n$(case x in x) printf "%s" $(printf foo  bar) ;; esac)\nEOF\nfalse';
    expect(exit(heredocCaseExec)).toBe(exit(heredocCaseExec.replace('foo  bar', 'foo bar')));
    const evenBackslashHeredoc = 'echo banner; cat <<EOF\nab\\\\\nEOF\nprintf  x\nfalse';
    expect(exit(evenBackslashHeredoc)).toBe(exit(evenBackslashHeredoc.replace('printf  x', 'printf x')));
    const unterminatedContinuedHeredoc = 'echo banner; cat <<EOF\nab\\\ncd  ef';
    expect(exit(unterminatedContinuedHeredoc)).not.toBe(exit(unterminatedContinuedHeredoc.replace('cd  ef', 'cd ef')));
    const continuationDelimiterHeredoc = 'echo banner; cat <<EOF\nx\nEO\\\nF\nprintf  x\nfalse';
    expect(exit(continuationDelimiterHeredoc)).toBe(exit(continuationDelimiterHeredoc.replace('printf  x', 'printf x')));
    const backtickHeredocParam = 'echo banner; printf "%s\\n" "`cat <<EOF\n\\${v:-$(printf "%s" "\\\\$(printf foo  bar)")}\nEOF\n`"; false';
    expect(exit(backtickHeredocParam)).not.toBe(exit(backtickHeredocParam.replace('foo  bar', 'foo bar')));
    const globProcessSub = 'echo banner; [[ x == @(<(printf x)) ]]; false';
    expect(exit(globProcessSub)).toBe(exit('echo banner; [[ x == @(<(printf  x)) ]]; false'));
    const quotedGlobProcessSub = 'echo banner; [[ x == @("<(printf x)") ]]; false';
    expect(exit(quotedGlobProcessSub)).not.toBe(exit('echo banner; [[ x == @("<(printf  x)") ]]; false'));
    const multiHeredoc = 'echo banner; cat <<A <<B\nx\\\nA\nfoo  bar\nA\nbaz  bar\nB\nfalse';
    expect(exit(multiHeredoc)).not.toBe(exit(multiHeredoc.replace('baz  bar', 'baz bar')));
    const backwardPendingHeredoc = 'echo banner; cat <<A <<B\nx\nA\\\n\nbaz  bar\nB\nfalse';
    expect(exit(backwardPendingHeredoc)).not.toBe(exit(backwardPendingHeredoc.replace('baz  bar', 'baz bar')));
    const continuationJoinedHeredocOperator = 'echo banner; cat <\\\n<EOF\nfoo  bar\nEOF\nfalse';
    expect(exit(continuationJoinedHeredocOperator)).not.toBe(exit(continuationJoinedHeredocOperator.replace('foo  bar', 'foo bar')));
    const quotedDelimiter = 'echo banner; cat <<\'E"\'\nbody\nE"\nprintf "%s\\n" "foo  bar"\nfalse';
    expect(exit(quotedDelimiter)).not.toBe(exit(quotedDelimiter.replace('foo  bar', 'foo bar')));
    const emptyQuotedHeredoc = 'echo banner; cat <<\'E"\'\nE"\nprintf \'%s\\n\' "foo  bar"\nfalse';
    expect(exit(emptyQuotedHeredoc)).not.toBe(exit(emptyQuotedHeredoc.replace('foo  bar', 'foo bar')));
    const zeroLengthHeredoc = 'echo banner; [[ x =~ $(cat <<EOF\nEO\\\nF\n) ]]; false';
    expect(exit(zeroLengthHeredoc)).toMatch(/^[0-9a-f]{16}$/);
  });

  it('keeps Bash ANSI-C string quoting distinct from ordinary single quotes', () => {
    const exit = (command) => errorSeriesKey('Bash', { command }, 'Exit code 1').key;
    // An escaped apostrophe inside $'...' does not close the string.
    expect(exit("echo $'can\\'t  stop'")).not.toBe(exit("echo $'can\\'t stop'"));
    expect(exit("echo $'can\\'t' next")).toBe(exit("echo $'can\\'t'    next"));
    expect(exit("echo $'can\\'t' next")).not.toBe(exit("echo $'can\\'t'next"));
    // Ordinary single quotes still keep whitespace verbatim.
    expect(exit("echo 'foo  bar'")).not.toBe(exit("echo 'foo bar'"));
  });

  it('normalizes backslash-newline continuations in Bash commands', () => {
    const exit = (command) => errorSeriesKey('Bash', { command }, 'Exit code 1').key;
    expect(exit('grep foo \\\nbar file')).toBe(exit('grep foo bar file'));
    expect(exit('echo "foo \\\nbar"')).toBe(exit('echo "foo bar"'));
    // Bash does not treat a backslash-CRLF as a continuation: it escapes the CR and the LF separates commands.
    expect(exit('printf one \\\r\nprintf two')).not.toBe(exit('printf one printf two'));
    // A backslash not followed by a line break still escapes the next character.
    expect(exit('echo \\ foo')).not.toBe(exit('echo foo'));
  });

  it('keys PowerShell commands by the command with PowerShell escaping', () => {
    const exit = (command) => errorSeriesKey('PowerShell', { command }, 'Exit code 1').key;
    const listing = exit('Get-ChildItem   C:\\repo');
    expect(listing).toMatch(/^[0-9a-f]{16}$/);
    expect(exit('Get-ChildItem C:\\repo')).toBe(listing);
    expect(exit('Get-Content README.md')).not.toBe(listing);
    // PowerShell continues a line with a backtick, not a backslash.
    expect(exit('Get-ChildItem `\nC:\\repo')).toBe(exit('Get-ChildItem C:\\repo'));
    expect(exit('Get-ChildItem `\r\nC:\\repo')).toBe(exit('Get-ChildItem C:\\repo'));
    // PowerShell escapes whitespace with a backtick; a backslash is a literal path character.
    expect(exit('Write-Output foo` bar')).not.toBe(exit('Write-Output foo bar'));
    expect(exit('Write-Output foo`  bar')).not.toBe(exit('Write-Output foo` bar'));
    expect(exit('Get-Item dir\\ sub')).toBe(exit('Get-Item dir\\  sub'));
    expect(exit('Get-ChildItem C:\\repo\r\n')).toBe(exit('Get-ChildItem C:\\repo'));
    // Joined subexpression openers work with backtick LF and CRLF continuations.
    const joinedLf = '$x = "$`\n(Write-Output "a  b")"';
    expect(exit(joinedLf)).toBe(exit('$x = "$(Write-Output "a  b")"'));
    expect(exit(joinedLf)).not.toBe(exit(joinedLf.replace('a  b', 'a b')));
    const joinedCrlf = '$x = "$`\r\n(Write-Output "a  b")"';
    expect(exit(joinedCrlf)).toBe(exit('$x = "$(Write-Output "a  b")"'));
    expect(exit(joinedCrlf)).not.toBe(exit(joinedCrlf.replace('a  b', 'a b')));
    // PowerShell comments are skipped before quote handling.
    const psComment = '# "\nbanner\n"a  b"\nexit 1';
    expect(exit(psComment)).not.toBe(exit('# "\nbanner\n"a b"\nexit 1'));
    expect(exit(psComment)).toBe(exit('# ignored comment\nbanner\n"a  b"\nexit 1'));
    // PowerShell here-strings are literal spans, including quotes and spacing inside them.
    const hereString = '$query = @"\nSELECT "a  b"\n"@\nexit 1';
    expect(exit(hereString)).toBe(exit('$query   =   @"\nSELECT "a  b"\n"@\nexit 1'));
    expect(exit(hereString)).not.toBe(exit('$query = @"\nSELECT "a b"\n"@\nexit 1'));
    expect(exit("$q = @'\nA  B\n'@\nexit 1")).not.toBe(exit("$q = @'\nA B\n'@\nexit 1"));
  });

  it('keys a non-bare Exit code failure by the command too, so a shared banner does not join commands', () => {
    // pytest prints the same first line for every run; the command tells the runs apart.
    const banner = 'Exit code 1\n============ test session starts ============';
    expect(errorSeriesKey('Bash', { command: 'pytest tests/a' }, banner).key)
      .not.toBe(errorSeriesKey('Bash', { command: 'pytest tests/b' }, banner).key);
    expect(errorSeriesKey('Bash', { command: 'pytest tests/b' }, banner).key)
      .not.toBe(errorSeriesKey('Bash', { command: 'pytest tests/c' }, banner).key);
    // Known limit (current behaviour): one command rerun after each fix keeps its banner-only
    // signature, so its reruns share a series; the signature sees the first output line only.
    expect(errorSeriesKey('Bash', { command: 'pytest tests/a' }, `${banner}\nFAILED test_one`).key)
      .toBe(errorSeriesKey('Bash', { command: 'pytest tests/a' }, `${banner}\nFAILED test_two`).key);
  });

  it('keys Exit code errors of other tools by the signature alone', () => {
    expect(errorSeriesKey('Read', { file_path: 'a' }, 'Exit code 1').key).toMatch(/^[0-9a-f]{16}$/);
  });

  it('keys mutating commands on the same file by (tool, path)', () => {
    const rm1 = errorSeriesKey('Bash', { command: 'rm -f /tmp/file-a.json' }, 'Error: EPERM: operation not permitted');
    const rm2 = errorSeriesKey('Bash', { command: 'rm -f /tmp/file-a.json' }, 'rm: cannot remove: Is a directory');
    expect(rm1.key).toBe(rm2.key);
    expect(rm1.key).toMatch(/^[0-9a-f]{16}$/);
    expect(rm1.path).toBe('/tmp/file-a.json');
    expect(rm1.key).not.toBe(errorSeriesKey('Bash', { command: 'rm -f /tmp/file-b.json' }, 'Error: EPERM: operation not permitted').key);
  });

  it('recognizes mutating commands and rejects non-mutating ones', () => {
    expect(mutatedFilePath('Bash', { command: 'mv old.txt new.txt' })).toBe('new.txt');
    expect(mutatedFilePath('Bash', { command: "sed -i 's/a/b/' config.yml" })).toBe('config.yml');
    expect(mutatedFilePath('Bash', { command: "sed 's/a/b/' config.yml" })).toBeNull();
    expect(mutatedFilePath('Bash', { command: 'tee result.log < input' })).toBe('result.log');
    expect(mutatedFilePath('Bash', { command: 'git apply patch.diff' })).toBe('patch.diff');
    expect(mutatedFilePath('Bash', { command: 'git status' })).toBeNull();
    expect(mutatedFilePath('Bash', { command: 'rm -f file > /dev/null' })).toBe('file');
    expect(mutatedFilePath('Bash', { command: 'cat file && rm file' })).toBeNull();
    expect(mutatedFilePath('Bash', { command: 'echo hello' })).toBeNull();
    expect(mutatedFilePath('Read', { file_path: '/tmp/file-a.json' })).toBeNull();
  });
});

describe('hashSignature', () => {
  it('hashes the signature deterministically into 16 hex characters', () => {
    expect(hashSignature('abc')).toMatch(/^[0-9a-f]{16}$/);
    expect(hashSignature('abc')).toBe(hashSignature('abc'));
    expect(hashSignature('abc')).not.toBe(hashSignature('abd'));
  });
});
