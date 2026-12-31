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

  it('returns other commands unchanged', () => {
    for (const command of ['omc team status demo', 'ls -la', "omc team api send-message --input '{}' --json"]) {
      expect(teamApiCommandHead(command)).toBe(command);
    }
  });
});

describe('renderTeamApiText and renderTeamApiJsonStdin', () => {
  it('refuses text with a line equal to the marker', () => {
    expect(() => renderText(OMC, 'before\nOMC_TEXT\nafter')).toThrow('text must not contain a line equal to OMC_TEXT');
  });

  it('accepts text that only starts with the marker', () => {
    const text = 'OMC_TEXT and more\n  OMC_TEXT';

    expect(() => renderText(OMC, text)).not.toThrow();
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
