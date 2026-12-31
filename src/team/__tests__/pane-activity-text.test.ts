import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { paneActivityText } from '../pane-readiness.js';

const FRAMES_ROOT = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'pane-frames');

describe('paneActivityText', () => {
  it('ignores the elapsed timer, spinner glyph and the HUD below the input box', () => {
    const early = paneActivityText('✻ Thinking… (12m 3s · esc to interrupt)\n❯ \nHUD 41%');
    const later = paneActivityText('✶ Thinking… (14m 9s · esc to interrupt)\n❯ \nHUD 57%');
    expect(later).toBe(early);
  });

  it('ignores a HUD below an idle prompt with no output above it', () => {
    const early = paneActivityText('❯ \nHUD 41%');
    const later = paneActivityText('❯ \nHUD 57%');
    expect(later).toBe(early);
  });

  it('keeps the spinner and output below a submitted prompt the provider is still executing', () => {
    const early = readFileSync(join(FRAMES_ROOT, 'claude/unversioned/busy-thinking-after-trigger.txt'), 'utf8');
    expect(paneActivityText(early, 'claude')).toContain('Thinking');
    expect(paneActivityText(`${early}\n⏺ Read(inbox.md) → three tasks`, 'claude')).not.toBe(
      paneActivityText(early, 'claude'),
    );
  });

  it('keeps a quoted ">" output line near the bottom that is not the input box', () => {
    const frame = readFileSync(join(FRAMES_ROOT, 'claude/synthetic/prompt-glyph-in-output.txt'), 'utf8');
    const changed = frame.replace('Then write the shutdown ack.', 'Then write a different ack.');
    expect(paneActivityText(changed, 'claude')).not.toBe(paneActivityText(frame, 'claude'));
    expect(paneActivityText(frame, 'claude')).toContain('Then write the shutdown ack');
  });

  it('keeps the output below the blank row of a quote', () => {
    const quote = readFileSync(join(FRAMES_ROOT, 'claude/synthetic/prompt-glyph-in-output.txt'), 'utf8');
    const frame = quote.replace('  > Then write', '  >\n  > Then write');
    expect(frame).not.toBe(quote);
    const changed = frame.replace('Then write the shutdown ack.', 'Then write a different ack.');
    expect(paneActivityText(changed, 'claude')).not.toBe(paneActivityText(frame, 'claude'));
  });

  it.each([
    ['a busy row with a token counter', ['⏺ The inbox says:', '  >', '✻ Thinking… (3m 2s · ↓ 3.2k tokens · esc to interrupt)'], '3.2k', '3.9k'],
    ['a new message', ['⏺ The inbox says:', '  >', '⏺ Ran 12 tests'], '12', '14'],
    ['plain text after a quote that ends in a blank row', ['⏺ The inbox says:', '  > Claim this task.', '  >', '  Ran 12 tests'], '12', '14'],
    ['more rows than an input box has below it', ['⏺ The inbox says:', '  >', '  one', '  two', '  three', '  Ran 12 tests'], '12', '14'],
  ])('does not take a bare quote marker for the input box when it has below it %s', (_name, rows, before, after) => {
    const frame = rows.join('\n');
    expect(paneActivityText(frame.replace(before, after), 'claude')).not.toBe(paneActivityText(frame, 'claude'));
  });

  it('ignores the status rows below a Codex input box that shows its placeholder', () => {
    const frame = readFileSync(join(FRAMES_ROOT, 'codex/0.167.0/idle.txt'), 'utf8');
    const early = paneActivityText(frame, 'codex');
    expect(frame).toContain('for shortcuts');
    expect(early).not.toContain('shortcuts');
    expect(paneActivityText(frame.replace('? for shortcuts', '41% context left'), 'codex')).toBe(early);
  });

  it.each(['? for shortcuts', '← for agents', '41% context left', '41% context remaining', '⌃J newline'])(
    'ignores the rows below an unframed input row whose only known footer is "%s"',
    (footer) => {
      const screen = (hud: string): string => ['• Done', '', '› Write tests for @filename', '', footer, hud].join('\n');
      expect(paneActivityText(screen('HUD 58%'), 'codex')).toBe(paneActivityText(screen('HUD 41%'), 'codex'));
      expect(paneActivityText(screen('HUD 41%'), 'codex')).toBe('Done');
    },
  );

  it('keeps ordinary output below an unframed prompt row', () => {
    const screen = (output: string): string => ['• Done', '', '› Write tests for @filename', '', 'Reading the context file', output].join('\n');
    expect(paneActivityText(screen('Ran 14 tests'), 'codex')).not.toBe(paneActivityText(screen('Ran 12 tests'), 'codex'));
    expect(paneActivityText(screen('Ran 12 tests'), 'codex')).toContain('Ran 12 tests');
  });

  it.each([['is empty', '❯  '], ['holds a draft', '❯ a']])('ignores the HUD below a framed Claude input box that %s', (_name, prompt) => {
    const frame = readFileSync(join(FRAMES_ROOT, 'claude/2.1.142/idle-gutter.txt'), 'utf8').trimEnd().replace(/❯ {2}/u, prompt);
    expect(frame).toContain(`│ ${prompt}`);
    const screen = (hud: string): string => `${frame}\n${hud}\nrow 2\nrow 3\nrow 4`;
    expect(paneActivityText(screen('HUD 58%'), 'claude')).toBe(paneActivityText(screen('HUD 41%'), 'claude'));
    expect(paneActivityText(screen('HUD 41%'), 'claude')).toContain('Welcome to Claude Code');
  });

  it('ignores the HUD below a Claude input box that holds a draft', () => {
    const rule = '─'.repeat(40);
    const screen = (hud: string): string => ['⏺ Done', rule, '❯ a draft', rule, hud, 'row 2', 'row 3', 'row 4'].join('\n');
    expect(paneActivityText(screen('HUD 58%'), 'claude')).toBe(paneActivityText(screen('HUD 41%'), 'claude'));
  });

  it('keeps the token counter, which grows while the worker makes progress', () => {
    expect(paneActivityText('↓ 3.9k tokens')).not.toBe(paneActivityText('↓ 3.2k tokens'));
  });
});
