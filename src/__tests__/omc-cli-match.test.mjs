/**
 * The omc CLI matcher (scripts/lib/omc-cli-match.mjs) lets a subcommand through by its text only for one indivisible shell command.
 * With OMC_CLI_REDIRECTION_GUARD=1 a redirection (> >> 2> <) is shell syntax too and must not pass the bootstrap check of the goal guard.
 * Without the switch the matcher keeps its previous behaviour, where a redirection passes.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import process from 'node:process';
import { matchesOmcCliSubcommand } from '../../scripts/lib/omc-cli-match.mjs';

// The same subcommand patterns that scripts/pre-tool-enforcer.mjs passes for cancel and ultragoal.
const CANCEL_CLI_SUBCOMMAND_PATTERN = /^(?:state\s+(?:clear|read|write|list-active|get-status)|cancel)(?:\s|$)/;
const ULTRAGOAL_CLI_SUBCOMMAND_PATTERN = /^ultragoal\s+(?:status|checkpoint)(?:\s|$)/;

describe('matchesOmcCliSubcommand without OMC_CLI_REDIRECTION_GUARD', () => {
  afterEach(() => {
    delete process.env.OMC_CLI_REDIRECTION_GUARD;
  });

  it('keeps the previous behaviour: a redirection still passes', () => {
    expect(matchesOmcCliSubcommand('omc cancel > /tmp/out', CANCEL_CLI_SUBCOMMAND_PATTERN)).toBe(true);
    expect(matchesOmcCliSubcommand('omc cancel 2>/dev/null', CANCEL_CLI_SUBCOMMAND_PATTERN)).toBe(true);
  });

  it('still refuses a chained command', () => {
    expect(matchesOmcCliSubcommand('omc cancel && echo hi', CANCEL_CLI_SUBCOMMAND_PATTERN)).toBe(false);
  });
});

describe('matchesOmcCliSubcommand with a redirection and OMC_CLI_REDIRECTION_GUARD=1', () => {
  beforeEach(() => {
    process.env.OMC_CLI_REDIRECTION_GUARD = '1';
  });

  afterEach(() => {
    delete process.env.OMC_CLI_REDIRECTION_GUARD;
  });

  it('still matches a plain omc cancel', () => {
    expect(matchesOmcCliSubcommand('omc cancel', CANCEL_CLI_SUBCOMMAND_PATTERN)).toBe(true);
  });

  it.each([
    'omc cancel > /tmp/out',
    'omc cancel >> /tmp/out',
    'omc cancel 2>/tmp/out',
    'omc cancel < /etc/hostname',
    'gjc cancel >/tmp/out',
    'node /opt/omc/oh-my-claudecode.js cancel > /tmp/out',
  ])('refuses %s', (command) => {
    expect(matchesOmcCliSubcommand(command, CANCEL_CLI_SUBCOMMAND_PATTERN)).toBe(false);
  });

  it('refuses an ultragoal subcommand with a redirection', () => {
    expect(matchesOmcCliSubcommand('omc ultragoal status > /tmp/out', ULTRAGOAL_CLI_SUBCOMMAND_PATTERN)).toBe(false);
    expect(matchesOmcCliSubcommand('omc ultragoal status', ULTRAGOAL_CLI_SUBCOMMAND_PATTERN)).toBe(true);
  });

  it('refuses a chained command', () => {
    expect(matchesOmcCliSubcommand('omc cancel && echo hi', CANCEL_CLI_SUBCOMMAND_PATTERN)).toBe(false);
  });

  it('lets a quoted > or < through as the text of an argument', () => {
    expect(matchesOmcCliSubcommand('omc ultragoal checkpoint --evidence "tests: 12 -> 0 failures"', ULTRAGOAL_CLI_SUBCOMMAND_PATTERN)).toBe(true);
    expect(matchesOmcCliSubcommand("omc ultragoal status --note 'build > 0 errors'", ULTRAGOAL_CLI_SUBCOMMAND_PATTERN)).toBe(true);
    expect(matchesOmcCliSubcommand('omc cancel --reason "a < b"', CANCEL_CLI_SUBCOMMAND_PATTERN)).toBe(true);
  });

  it('refuses a redirection outside the quotes, also next to a quoted one', () => {
    expect(matchesOmcCliSubcommand('omc cancel --reason "a > b" > /tmp/out', CANCEL_CLI_SUBCOMMAND_PATTERN)).toBe(false);
    expect(matchesOmcCliSubcommand('omc cancel 2>/dev/null', CANCEL_CLI_SUBCOMMAND_PATTERN)).toBe(false);
    expect(matchesOmcCliSubcommand('omc cancel \\" > /tmp/out "a"', CANCEL_CLI_SUBCOMMAND_PATTERN)).toBe(false);
    expect(matchesOmcCliSubcommand(`omc cancel $'\\'' > /tmp/out 'x'`, CANCEL_CLI_SUBCOMMAND_PATTERN)).toBe(false);
    expect(matchesOmcCliSubcommand('omc cancel "unterminated > /tmp/out', CANCEL_CLI_SUBCOMMAND_PATTERN)).toBe(false);
  });
});
