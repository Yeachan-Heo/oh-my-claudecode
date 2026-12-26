import { describe, it, expect } from 'vitest';
import { a2aCommand } from '../a2a.js';

describe('omc a2a command tree', () => {
  const cmd = a2aCommand();
  const agents = cmd.commands.find((c) => c.name() === 'agents');

  it('has the agents subcommands list, show, enable and disable', () => {
    expect(agents?.commands.map((c) => c.name()).sort()).toEqual(['disable', 'enable', 'list', 'show']);
  });

  it('has login with a name argument', () => {
    const login = cmd.commands.find((c) => c.name() === 'login');
    expect(login?.registeredArguments.map((a) => a.name())).toEqual(['name']);
  });

  it('has discover with an --add option and takes a URL argument', () => {
    const discover = cmd.commands.find((c) => c.name() === 'discover');
    expect(discover?.registeredArguments.map((a) => a.name())).toEqual(['url']);
    expect(discover?.options.map((o) => o.long)).toContain('--add');
  });
});
