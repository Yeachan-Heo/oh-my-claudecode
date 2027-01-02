import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetPaneRulesCacheForTests } from '../pane-rules.js';
import {
  classifyPane,
  claudeResumeChoiceFocus,
  detectClaudeStartupDialog,
  observePane,
  paneAcceptsReply,
  paneHasActiveTask,
  paneHasChoiceDialog,
  paneLooksReady,
  paneShowsChoiceDialog,
} from '../pane-readiness.js';

const TYPED = '1. Fix the build';

const RESUME_OFFER = 'Resume this conversation?\n❯ 1. Resume\n  2. Start a new conversation\n';

describe('the Claude resume offer', () => {
  it('reads the offer as its own startup dialog, with Resume focused', () => {
    expect(detectClaudeStartupDialog(RESUME_OFFER, { resumeChoice: true })).toBe('claude_resume_choice');
    expect(claudeResumeChoiceFocus(RESUME_OFFER)).toBe('resume');
  });

  it.each([
    ['Start a new conversation', 'Resume this conversation?\n  1. Resume\n❯ 2. Start a new conversation\n'],
    ["Don't ask again", 'Resume this conversation?\n  1. Resume\n  2. Start a new conversation\n❯ 3. Don\'t ask again\n'],
    ['Resume from summary', 'Resume this conversation?\n  1. Resume\n❯ 2. Resume from summary\n'],
  ])('reads %s focused as another option, not as Resume', (_label, offer) => {
    expect(detectClaudeStartupDialog(offer, { resumeChoice: true })).toBe('claude_resume_choice');
    expect(claudeResumeChoiceFocus(offer)).toBe('other');
  });

  it('reads the question and the options wrapped over narrow lines', () => {
    const wrapped = 'Resume this\nconversation?\n❯ 1. Resume\n  2. Start a new\n  conversation\n';
    expect(detectClaudeStartupDialog(wrapped, { resumeChoice: true })).toBe('claude_resume_choice');
    expect(claudeResumeChoiceFocus(wrapped)).toBe('resume');
  });

  it('reads a Resume focused without its number, framed by a box border', () => {
    const framed = '│ Resume this conversation? │\n│ ❯ Resume                  │\n│   Start a new conversation │\n';
    expect(claudeResumeChoiceFocus(framed)).toBe('resume');
  });

  it('does not read a conversation that quotes the question above an empty input line', () => {
    const reply = '⏺ I saw the "Resume this conversation?" dialog earlier.\n────\n❯ \n────\n';
    expect(detectClaudeStartupDialog(reply, { resumeChoice: true })).toBeNull();
    expect(claudeResumeChoiceFocus(reply)).toBeNull();
  });

  it('does not read the question above typed text in the input line as an offer', () => {
    const typed = 'Resume this conversation?\n❯ hello\n';
    expect(detectClaudeStartupDialog(typed, { resumeChoice: true })).toBeNull();
    expect(claudeResumeChoiceFocus(typed)).toBeNull();
  });

  it('reads no offer when the question is not on screen', () => {
    expect(claudeResumeChoiceFocus('❯ 1. Resume\n  2. Start a new conversation\n')).toBeNull();
  });

  it('refuses a typed reply while the offer is open', () => {
    expect(paneAcceptsReply(RESUME_OFFER, false, 'claude')).toBe(false);
  });

  it('reads no offer unless the caller resumes a conversation', () => {
    expect(detectClaudeStartupDialog(RESUME_OFFER)).toBeNull();
    expect(detectClaudeStartupDialog(RESUME_OFFER, { resumeChoice: false })).toBeNull();
  });

  it('reads a focused Resume whose label wraps under it as another option', () => {
    const wrapped = 'Resume this conversation?\n❯ 1. Resume\nfrom summary\n  2. Start a new conversation\n';
    expect(detectClaudeStartupDialog(wrapped, { resumeChoice: true })).toBe('claude_resume_choice');
    expect(claudeResumeChoiceFocus(wrapped)).toBe('other');
  });

  it('lets an ask-user-question reply through when the offer is only quoted above its choices', () => {
    const ask = [
      '⏺ Earlier I wrote "Resume from summary" in the notes.',
      'Which one should I use?',
      '❯ 1. Tak',
      '  2. Nie',
      'Enter to select · ↑/↓ to navigate · Esc to cancel',
    ].join('\n');
    expect(paneAcceptsReply(ask, true, 'claude')).toBe(true);
  });
});
describe('paneShowsChoiceDialog without typed text', () => {
  it('reads a focused numbered line with its options below as an open choice dialog', () => {
    expect(paneShowsChoiceDialog('❯ 1. Yes\n  2. No\n', 'claude')).toBe(true);
    expect(paneShowsChoiceDialog('› 1. Yes\n  2. No\n', 'codex')).toBe(true);
  });

  it('reads a focused last option with the option above it as an open choice dialog', () => {
    expect(paneHasChoiceDialog('  1. Yes\n› 2. No, quit\nPress enter to continue\n', 'codex')).toBe(true);
  });

  it('does not read a lone numbered line in the input field as an open choice dialog', () => {
    expect(paneShowsChoiceDialog('❯ 1. Fix the build\n', 'claude')).toBe(false);
    expect(paneShowsChoiceDialog('› 1. Fix the build\n', 'codex')).toBe(false);
  });
});

describe('paneShowsChoiceDialog with the typed text on the input line', () => {
  it.each([
    ['Claude', 'claude', '❯ 1. Fix the build'],
    ['Codex', 'codex', '› 1. Fix the build'],
    ['a framed input line', undefined, '│ ❯ 1. Fix the build │'],
  ] as const)('does not read the %s echoing the typed text as a dialog', (_label, provider, screen) => {
    expect(paneShowsChoiceDialog(`${screen}\n`, provider, TYPED)).toBe(false);
  });

  it('accepts a wrapped echo that holds only the start of a long text', () => {
    const typed = '1. Fix the build, then run the whole suite and report every failing test name back here.';
    const screen = [
      '❯ 1. Fix the build, then run the',
      '  whole suite and report every',
      '  failing test name back here.',
    ].join('\n');
    expect(paneShowsChoiceDialog(screen, 'claude', typed)).toBe(false);
  });

  it('compares the echo with white space removed', () => {
    expect(paneShowsChoiceDialog('❯ 1. Fix the build\n  2. No\n', 'claude', '1.   Fix\tthe build\n2.No')).toBe(false);
  });

  it('reads a focused line longer than the typed text as a dialog', () => {
    expect(paneShowsChoiceDialog('❯ 1. Fix the build\n  2. No\n', 'claude', '1. Fix')).toBe(true);
  });

  it('reads a focused line that does not start the typed text as a dialog', () => {
    expect(paneShowsChoiceDialog('❯ 1. Fix the build\n  2. No\n', 'claude', 'Fix the build')).toBe(true);
  });

  it('keeps another focused choice on screen as an open dialog', () => {
    const screen = 'Do you want to proceed?\n❯ 1. Yes\n  2. No\n';
    expect(paneShowsChoiceDialog(screen, 'claude', TYPED)).toBe(true);
  });

  it('keeps the footer of a choice dialog below the echo as an open dialog', () => {
    const screen = '❯ 1. Fix the build\n  2. No\nEsc to cancel\n';
    expect(paneShowsChoiceDialog(screen, 'claude', TYPED)).toBe(true);
  });

  it.each([
    ['Claude', 'claude', '❯ 1. Yes\n  2. No\n'],
    ['Codex', 'codex', '› 1. Yes\n  2. No\n'],
    ['a framed dialog', undefined, '│ ❯ 1. Yes │\n│   2. No │\n'],
  ] as const)('keeps a %s window open when the typed text starts with its focused choice', (_label, provider, screen) => {
    expect(paneShowsChoiceDialog(screen, provider, '1. Yes, please')).toBe(true);
  });

  it('keeps a window open when a numbered line under the echo is not in the typed text', () => {
    expect(paneShowsChoiceDialog('❯ 1. a\n  3. c\n', 'claude', '1. a\n2. b')).toBe(true);
  });

  it('reads a numbered text over several lines as the input, not as a dialog', () => {
    expect(paneShowsChoiceDialog('❯ 1. a\n  2. b\n', 'claude', '1. a\n2. b')).toBe(false);
    expect(paneShowsChoiceDialog('› 1. a\n  2. b\n', 'codex', '1. a\n2. b')).toBe(false);
  });

  it('accepts a wrapped echo that holds a dialog footer inside the typed text', () => {
    const typed = 'Update the dialog documentation: rename Esc to cancel to Esc to close.';
    const screen = [
      '❯ Update the dialog documentation: rename',
      '  Esc to cancel to Esc to close.',
    ].join('\n');
    expect(paneShowsChoiceDialog(screen, 'claude', typed)).toBe(false);
  });

  it('keeps a dialog footer below the wrapped echo as an open dialog', () => {
    const typed = 'Update the dialog documentation: rename Esc to cancel to Esc to close.';
    const screen = [
      '❯ Update the dialog documentation: rename',
      '  Esc to cancel to Esc to close.',
      'Esc to cancel',
    ].join('\n');
    expect(paneShowsChoiceDialog(screen, 'claude', typed)).toBe(true);
  });
});

describe('the choice footer of a busy provider wrapped in a narrow pane', () => {
  it('does not read a work line whose timer wrapped to the next line as a choice dialog', () => {
    expect(paneHasChoiceDialog('› \n⠏ Working (esc to cancel,\n12s)\n', 'gemini')).toBe(false);
  });

  it('does not read a work line whose timer is on one line as a choice dialog', () => {
    expect(paneHasChoiceDialog('› \n⠏ Working (esc to cancel, 12s)\n', 'gemini')).toBe(false);
  });

  it('still reads a choice footer alone on its line as an open dialog', () => {
    expect(paneHasChoiceDialog('› \nEsc to cancel\n', 'gemini')).toBe(true);
  });
});

describe('the input field holding text that mentions a choice', () => {
  it('does not read draft text that mentions the footer key as a choice footer', () => {
    expect(paneHasChoiceDialog('› \nrename Esc to cancel\n', 'gemini')).toBe(false);
    expect(paneHasChoiceDialog('› \nEsc to cancel to close\n', 'gemini')).toBe(false);
  });

  it('reads a footer row with hints before the key, or framed, as an open choice dialog', () => {
    expect(paneHasChoiceDialog('› \n│ Enter to confirm · Esc to cancel │\n', 'gemini')).toBe(true);
    expect(paneHasChoiceDialog('› \n↑/↓ to navigate · Esc to cancel\n', 'gemini')).toBe(true);
  });

  it('accepts a reply at a Codex input holding numbered text', () => {
    expect(paneAcceptsReply('Ask Codex to do anything\n› 1. Fix the build\n', false, 'codex')).toBe(true);
  });

  it('accepts a reply at a Claude input holding the footer key as its text', () => {
    expect(paneAcceptsReply('❯ Esc to cancel\n', false, 'claude')).toBe(true);
  });
});

describe('paneAcceptsReply with the reply on the input line', () => {
  const REPLY = 'Please press the key: Esc to cancel';

  it.each([
    ['Claude', 'claude', '❯ Please press the key:\n  Esc to cancel\n'],
    ['Codex', 'codex', '› Please press the key:\n  Esc to cancel\n'],
  ] as const)('accepts a %s reply whose wrapped echo starts a row with the footer words', (_label, provider, screen) => {
    expect(paneAcceptsReply(screen, false, provider)).toBe(false);
    expect(paneAcceptsReply(screen, false, provider, REPLY)).toBe(true);
  });

  it('refuses a reply that does not hold the footer row below the echo', () => {
    expect(paneAcceptsReply('❯ Please press the key:\n  Esc to cancel\n', false, 'claude', 'Please press the key.')).toBe(false);
  });

  it('refuses a Claude choice dialog with its footer below the reply', () => {
    const dialog = 'Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel\n';
    expect(paneAcceptsReply(dialog, false, 'claude', REPLY)).toBe(false);
  });

  it('refuses a Codex selection window for a typed reply', () => {
    expect(paneAcceptsReply('Update available\n› 1. Update now\n  2. Skip\nPress enter to continue\n', false, 'codex', REPLY)).toBe(false);
    expect(paneAcceptsReply('Update available\n› 1. Update now\n  2. Skip\n  Esc to cancel\n', false, 'codex', REPLY)).toBe(false);
  });
});

describe('a rules file that sets the Codex prompt, with numbered text in the input line', () => {
  const savedRulesFile = process.env.OMC_PANE_RULES_FILE;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'pane-readiness-'));
    const file = join(dir, 'pane-rules.json');
    writeFileSync(file, JSON.stringify({ providers: { codex: { idlePromptLine: { source: '^\\s*›', flags: '' } } } }));
    process.env.OMC_PANE_RULES_FILE = file;
    resetPaneRulesCacheForTests();
  });

  afterEach(() => {
    resetPaneRulesCacheForTests();
    if (savedRulesFile === undefined) delete process.env.OMC_PANE_RULES_FILE;
    else process.env.OMC_PANE_RULES_FILE = savedRulesFile;
    rmSync(dir, { recursive: true, force: true });
  });

  it('is ready while a message starting with "1. " is typed into the input line', () => {
    expect(paneLooksReady('Ask Codex to do anything\n› 1. Fix the build\n', 'codex')).toBe(true);
  });

  it('is not ready while a real numbered choice dialog is drawn', () => {
    expect(paneLooksReady('Update available\n› 1. Update now\n  2. Skip\n', 'codex')).toBe(false);
  });
});

describe('the Cursor input field', () => {
  it('reads an empty arrow prompt as ready and idle only with the Cursor patterns', () => {
    expect(paneLooksReady('→ ', 'cursor')).toBe(true);
    expect(classifyPane(observePane('→ ', 'cursor')).kind).toBe('idle');
    expect(paneLooksReady('→ ')).toBe(false);
  });

  it('reads a Cursor work line with its stop hint as active only with the Cursor patterns', () => {
    expect(paneHasActiveTask('→ Read inbox.md\nctrl+c to stop', 'cursor')).toBe(true);
    expect(paneHasActiveTask('→ Read inbox.md\nctrl+c to stop')).toBe(false);
  });
});
