import { afterAll, describe, expect, it, vi } from 'vitest';

const originalSkipParse = process.env.OMC_CLI_SKIP_PARSE;
process.env.OMC_CLI_SKIP_PARSE = '1';

afterAll(() => {
  if (originalSkipParse === undefined) delete process.env.OMC_CLI_SKIP_PARSE;
  else process.env.OMC_CLI_SKIP_PARSE = originalSkipParse;
});

describe('omc memory command registration', () => {
  it('registers inbox list, accept and reject, and recall-log under memory', async () => {
    vi.resetModules();
    const { buildProgram } = await import('../index.js');
    const memory = buildProgram().commands.find(command => command.name() === 'memory');
    expect(memory).toBeDefined();

    const inbox = memory!.commands.find(command => command.name() === 'inbox');
    expect(inbox?.commands.map(command => command.name())).toEqual(['list', 'accept', 'reject']);

    const accept = inbox!.commands.find(command => command.name() === 'accept');
    expect(accept?.options.find(option => option.long === '--as')?.argChoices).toEqual(['note', 'directive', 'wiki']);

    const recallLog = memory!.commands.find(command => command.name() === 'recall-log');
    expect(recallLog?.options.some(option => option.long === '--tail')).toBe(true);
  });

  it('registers the entry, history, delete, share, projects and semantic subcommands under memory', async () => {
    vi.resetModules();
    const { buildProgram } = await import('../index.js');
    const memory = buildProgram().commands.find(command => command.name() === 'memory');

    const names = memory!.commands.map(command => command.name());
    expect(names).toEqual(expect.arrayContaining([
      'list', 'show', 'edit', 'undo', 'approve', 'revoke', 'history', 'delete', 'share', 'projects', 'semantic',
    ]));
  });

  it('gives the entry commands and history the --global option that addresses the global library', async () => {
    vi.resetModules();
    const { buildProgram } = await import('../index.js');
    const memory = buildProgram().commands.find(command => command.name() === 'memory');

    const withGlobal = ['list', 'show', 'edit', 'undo', 'approve', 'revoke', 'history'].filter(name =>
      memory!.commands.find(command => command.name() === name)?.options.some(option => option.long === '--global'));
    expect(withGlobal).toEqual(['list', 'show', 'edit', 'undo', 'approve', 'revoke', 'history']);
  });
});
