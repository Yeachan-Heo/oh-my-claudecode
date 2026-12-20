import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { secretCommand } from '../../cli/commands/secret.js';

let home: string;
let savedEnv: Record<string, string | undefined>;
let logged: string[];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'secret-cli-'));
  savedEnv = { OMC_HOME: process.env.OMC_HOME, OMC_ENABLE_TOOLS: process.env.OMC_ENABLE_TOOLS };
  process.env.OMC_HOME = join(home, 'omc');
  process.env.OMC_ENABLE_TOOLS = 'secrets';
  logged = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logged.push(args.join(' ')); });
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

async function run(args: string[]): Promise<void> {
  await secretCommand().parseAsync(['node', 'secret', ...args], { from: 'node' });
}

describe('omc secret', () => {
  it('refuses to run unless the secrets group is enabled', async () => {
    delete process.env.OMC_ENABLE_TOOLS;
    await expect(run(['list'])).rejects.toThrow(/OMC_ENABLE_TOOLS=secrets/);
  });

  it('set --value-file stores the value, and list prints the name and updatedAt but not the value', async () => {
    const file = join(home, 'value.txt');
    writeFileSync(file, 'sk-live-98765\n');
    await run(['set', 'STRIPE_KEY', '--kind', 'env', '--host', 'api.stripe.com', '--value-file', file]);
    logged = [];
    await run(['list']);
    const output = logged.join('\n');
    expect(output).toContain('STRIPE_KEY');
    expect(output).toContain('api.stripe.com');
    expect(output).toMatch(/\d{4}-\d{2}-\d{2}T/);
    expect(output).not.toContain('sk-live-98765');
  });

  it('set without --value-file on a non-terminal input fails and names --value-file', async () => {
    await expect(run(['set', 'STRIPE_KEY'])).rejects.toThrow(/--value-file/);
  });

  it('delete removes the entry', async () => {
    const file = join(home, 'value.txt');
    writeFileSync(file, 'v-123456\n');
    await run(['set', 'ABC_KEY', '--kind', 'env', '--value-file', file]);
    await run(['delete', 'ABC_KEY']);
    logged = [];
    await run(['list']);
    expect(logged.join('\n')).not.toContain('ABC_KEY');
  });
});
