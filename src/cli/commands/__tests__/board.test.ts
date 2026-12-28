import { describe, expect, it } from 'vitest';
import { boardCommand } from '../board.js';

function runHelp(): string {
  const run = boardCommand().commands.find((command) => command.name() === 'run');
  if (!run) throw new Error('the board command has no run subcommand');
  let text = '';
  run.configureOutput({ writeOut: (chunk) => { text += chunk; } });
  run.outputHelp();
  return text;
}

describe('omc board run --help', () => {
  it('says that verify runs the code the session may have changed', () => {
    expect(runHelp()).toMatch(/verify runs after each session, in the same checkout: it runs the code the session may have changed\./);
  });

  it('says that closing the terminal stops the run under nohup and that the project rules apply', () => {
    const help = runHelp();
    expect(help).toMatch(/Closing the terminal stops the run, also under nohup\./);
    expect(help).toMatch(/The project's and local permission rules apply to each session\./);
  });
});
