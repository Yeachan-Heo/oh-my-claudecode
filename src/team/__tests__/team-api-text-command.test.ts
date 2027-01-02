import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  renderTeamApiJsonStdin,
  renderTeamApiText,
  teamApiCommandHead,
} from '../../../scripts/lib/team-api-text-command.mjs';

const OMC = 'omc';
const BRIDGE = 'node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs';
const PREFIXES = [OMC, BRIDGE];
const INPUT = { team_name: 'demo', from_worker: 'worker-1', to_worker: 'leader-fixed' };

function renderText(prefix: string, text: string): string {
  return renderTeamApiText({ prefix, operation: 'send-message', input: INPUT, field: 'body', text });
}

function renderJson(prefix: string, json: Record<string, unknown>): string {
  return renderTeamApiJsonStdin({ prefix, operation: 'send-message', json });
}

/**
 * Runs a rendered command under sh, with a function named `show` in place of `omc`: it prints the here-document
 * the shell delivers to the command, so the output shows what the command would read on standard input.
 */
function deliveredBySh(rendered: string): string {
  const result = spawnSync('sh', ['-c', `show() { cat; }\n${rendered}`], { encoding: 'utf-8' });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

describe('teamApiCommandHead, on commands the renderers write', () => {
  it.each(PREFIXES)('returns the command line of a text form under the prefix %s', (prefix) => {
    const rendered = renderText(prefix, 'hello');

    expect(teamApiCommandHead(rendered)).toBe(
      `${prefix} team api send-message --input '${JSON.stringify(INPUT)}' --text-stdin body`,
    );
  });

  it.each(PREFIXES)('returns the command line of a text form with --json under the prefix %s', (prefix) => {
    const rendered = renderTeamApiText({ prefix, operation: 'send-message', input: INPUT, field: 'body', text: 'hello', jsonOutput: true });

    expect(teamApiCommandHead(rendered)).toBe(
      `${prefix} team api send-message --input '${JSON.stringify(INPUT)}' --text-stdin body --json`,
    );
  });

  it.each(PREFIXES)('returns the command line of a JSON form under the prefix %s', (prefix) => {
    const rendered = renderJson(prefix, { team_name: 'demo', from_worker: 'worker-1', to_worker: 'leader-fixed', body: 'hi' });

    expect(teamApiCommandHead(rendered)).toBe(`${prefix} team api send-message --input - --json`);
  });

  // Red on the code before the prefix allow-list: these prefixes were accepted and the command was cut to its first line.
  it.each([
    'echo "x"; omc',
    '# omc',
    '"omc"',
    'omc #',
  ])('returns a text form unchanged when the prefix is %s', (prefix) => {
    const rendered = renderText(prefix, 'hello');

    expect(teamApiCommandHead(rendered)).toBe(rendered);
  });

  it('returns a JSON form unchanged when the prefix runs another command first', () => {
    const rendered = renderJson('echo "a" && omc', { team_name: 'demo', body: 'hi' });

    expect(teamApiCommandHead(rendered)).toBe(rendered);
  });

  it('returns a command unchanged when the marker line carries more text', () => {
    const rendered = renderText(OMC, 'hello').replace(/\nOMC_TEXT$/, '\nOMC_TEXT; echo x');

    expect(teamApiCommandHead(rendered)).toBe(rendered);
  });

  it('returns a command unchanged when text follows the here-document opener on its line', () => {
    const rendered = renderText(OMC, 'hello').replace("<<'OMC_TEXT'\n", "<<'OMC_TEXT' && echo x\n");

    expect(teamApiCommandHead(rendered)).toBe(rendered);
  });

  it('returns a command unchanged when a line follows the marker', () => {
    const rendered = `${renderText(OMC, 'hello')}\necho done`;

    expect(teamApiCommandHead(rendered)).toBe(rendered);
  });

  it.each(PREFIXES)('still shortens a valid text form whose input has an apostrophe, under %s', (prefix) => {
    const rendered = renderTeamApiText({ prefix, operation: 'send-message', input: { team_name: "it's" }, field: 'body', text: 'hello' });

    expect(teamApiCommandHead(rendered)).toBe(`${prefix} team api send-message --input '{"team_name":"it\\u0027s"}' --text-stdin body`);
  });

  it('returns other commands unchanged', () => {
    for (const command of ['omc team status demo', 'ls -la', "omc team api send-message --input '{}' --json"]) {
      expect(teamApiCommandHead(command)).toBe(command);
    }
  });
});

const TEXT_INPUT = JSON.stringify(INPUT);
const CANONICAL: Array<[string, string]> = [
  ['text form', renderText(OMC, 'hello')],
  ['JSON form', renderJson(OMC, { team_name: 'demo', body: 'hi' })],
];

// Every case below changes a canonical command so that its parts do not re-render to the same text.
const TEXT_HEAD = (input: string, field = 'body') => `${OMC} team api send-message --input '${input}' --text-stdin ${field} <<'OMC_TEXT'`;
const JSON_HEAD = `${OMC} team api send-message --input - --json <<'OMC_TEXT'`;
const withBody = (head: string, body: string) => `${head}\n${body}\nOMC_TEXT`;

const TEXT_FORM_CASES: Array<[string, string]> = [
  ['invalid JSON in --input', withBody(TEXT_HEAD('{"team_name":"demo"'), 'hello')],
  ['empty --input', withBody(TEXT_HEAD(''), 'hello')],
  ['non-object JSON in --input written with spaces', withBody(TEXT_HEAD('[ 1 ]'), 'hello')],
  ['JSON in --input with spaces', withBody(TEXT_HEAD('{ "team_name": "demo" }'), 'hello')],
  ['JSON in --input with an escape for an ordinary character', withBody(TEXT_HEAD('{"team_name":"\\u0064emo"}'), 'hello')],
  ['an apostrophe written as a literal quote', withBody(TEXT_HEAD(`{"team_name":"it's"}`), 'hello')],
  ['a field name with an uppercase letter', withBody(TEXT_HEAD(TEXT_INPUT, 'Body'), 'hello')],
  ['--input in double quotes', withBody(`${OMC} team api send-message --input "{}" --text-stdin body <<'OMC_TEXT'`, 'hello')],
  ['--text-stdin before --input', withBody(`${OMC} team api send-message --text-stdin body --input '${TEXT_INPUT}' <<'OMC_TEXT'`, 'hello')],
  ['--input - with --text-stdin', withBody(`${OMC} team api send-message --input - --text-stdin body <<'OMC_TEXT'`, 'hello')],
  ['--json before --text-stdin', withBody(`${OMC} team api send-message --input '${TEXT_INPUT}' --json --text-stdin body <<'OMC_TEXT'`, 'hello')],
  ['--json twice', withBody(`${OMC} team api send-message --input '${TEXT_INPUT}' --text-stdin body --json --json <<'OMC_TEXT'`, 'hello')],
  ['--input with --json', withBody(`${OMC} team api send-message --input '${TEXT_INPUT}' --json <<'OMC_TEXT'`, 'hello')],
  ['a text line equal to the marker', withBody(TEXT_HEAD(TEXT_INPUT), 'hello\nOMC_TEXT\nworld')],
  ['a non-object JSON array in --input written without spaces', withBody(TEXT_HEAD('[1]'), 'hello')],
  ['a non-object JSON string written without spaces', withBody(TEXT_HEAD('"demo"'), 'hello')],
  ['a non-object JSON null in --input', withBody(TEXT_HEAD('null'), 'hello')],
  ['an operation name with a shell character, text form', withBody(`${OMC} team api x;sh --input '${TEXT_INPUT}' --text-stdin body <<'OMC_TEXT'`, 'hello')],
];

const JSON_FORM_CASES: Array<[string, string]> = [
  ['invalid JSON in the body', withBody(JSON_HEAD, '{"team_name":"demo"')],
  ['an empty body', withBody(JSON_HEAD, '')],
  ['a body with a line equal to the marker', withBody(JSON_HEAD, '{"a":1}\nOMC_TEXT')],
  ['JSON body with spaces', withBody(JSON_HEAD, '{ "team_name": "demo" }')],
  ['JSON body with an escape for an ordinary character', withBody(JSON_HEAD, '{"team_name":"\\u0064emo"}')],
  ['JSON followed by a blank line', withBody(JSON_HEAD, '{"a":1}\n')],
  ['non-object JSON body written with spaces', withBody(JSON_HEAD, '[ 1 ]')],
  ['--json before --input -', `${OMC} team api send-message --json --input - <<'OMC_TEXT'\n{"a":1}\nOMC_TEXT`],
  ['--input with a value and --json', `${OMC} team api send-message --input '{"a":1}' --json <<'OMC_TEXT'\n{"a":1}\nOMC_TEXT`],
  ['a non-object JSON array body written without spaces', withBody(JSON_HEAD, '[1]')],
  ['a non-object JSON null body', withBody(JSON_HEAD, 'null')],
  ['an operation name with a shell character, JSON form', `${OMC} team api x;sh --input - --json <<'OMC_TEXT'\n{"a":1}\nOMC_TEXT`],
];

const MUTATIONS: Array<[string, (command: string) => string]> = [
  ['an unquoted heredoc opener', (command) => command.replace("<<'OMC_TEXT'", '<<OMC_TEXT')],
  ['a marker line with a trailing space', (command) => command.replace(/\nOMC_TEXT$/, '\nOMC_TEXT ')],
  ['CRLF line endings', (command) => command.replace(/\n/g, '\r\n')],
];
const MUTATED_CASES: Array<[string, string]> = CANONICAL.flatMap(([form, rendered]) =>
  MUTATIONS.map(([change, mutate]): [string, string] => [`${change} in the ${form}`, mutate(rendered)]),
);

describe('teamApiCommandHead, on commands that must come back unchanged', () => {
  it.each([...TEXT_FORM_CASES, ...JSON_FORM_CASES, ...MUTATED_CASES])('returns the whole command unchanged for %s', (_name, command) => {
    expect(teamApiCommandHead(command)).toBe(command);
  });

  // Bash drops the NUL byte, so `OMC_` + NUL + `TEXT` reads as the marker and `touch x` would run as a command.
  // Before the NUL check the head was cut at the first line, so this returned the head (red on the old code).
  it('returns a text form that has a NUL byte in a body line unchanged', () => {
    const command = withBody(TEXT_HEAD(TEXT_INPUT), 'hello\nOMC_\0TEXT\ntouch x');

    expect(teamApiCommandHead(command)).toBe(command);
  });
});

describe('renderTeamApiText and renderTeamApiJsonStdin', () => {
  it('refuses text with a line equal to the marker', () => {
    expect(() => renderText(OMC, 'before\nOMC_TEXT\nafter')).toThrow('text must not contain a line equal to OMC_TEXT');
  });

  // Red on the code before the NUL check: the text was rendered, and the shell would end the here-document at the NUL byte.
  it('refuses text with a NUL byte in a line', () => {
    expect(() => renderText(OMC, 'hello\nOMC_\0TEXT\ntouch x')).toThrow('text must not contain a NUL byte');
  });

  it('accepts text that only starts with the marker', () => {
    const text = 'OMC_TEXT and more\n  OMC_TEXT';

    expect(() => renderText(OMC, text)).not.toThrow();
  });

  it.skipIf(process.platform === 'win32')('delivers text that only starts with the marker unchanged', () => {
    const text = 'OMC_TEXT and more\n  OMC_TEXT';

    expect(deliveredBySh(renderText('show', text))).toBe(`${text}\n`);
  });

  // The shell must hand the text over unchanged: the here-document is quoted, so nothing in it expands.
  it.skipIf(process.platform === 'win32')('delivers text with apostrophes, $(), backticks and $HOME unexpanded', () => {
    const text = "it's `printf hacked`, $(printf hacked), $HOME, \"double\" and \\n";

    expect(deliveredBySh(renderText('show', text))).toBe(`${text}\n`);
  });

  it.skipIf(process.platform === 'win32')('keeps a final newline of the text', () => {
    const text = 'first line\n  second line\n';

    expect(deliveredBySh(renderText('show', text))).toBe(`${text}\n`);
  });

  it.skipIf(process.platform === 'win32')('delivers the JSON form as one JSON object, unexpanded', () => {
    const json = { team_name: 'demo', body: "it's $(printf hacked) `id`" };

    expect(deliveredBySh(renderJson('show', json))).toBe(`${JSON.stringify(json)}\n`);
  });
});
