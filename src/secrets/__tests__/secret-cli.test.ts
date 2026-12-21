import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as store from '../../../scripts/lib/secret-store.mjs';
import { secretCommand } from '../../cli/commands/secret.js';

let home: string;
let savedEnv: Record<string, string | undefined>;
let logged: string[];
let errors: string[];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'secret-cli-'));
  savedEnv = { OMC_HOME: process.env.OMC_HOME, OMC_ENABLE_TOOLS: process.env.OMC_ENABLE_TOOLS };
  process.env.OMC_HOME = join(home, 'omc');
  process.env.OMC_ENABLE_TOOLS = 'secrets';
  logged = [];
  errors = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logged.push(args.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.join(' ')); });
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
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
  it('reports that the secrets group is off, with exit code 1 and no stack trace', async () => {
    delete process.env.OMC_ENABLE_TOOLS;
    await run(['list']);
    expect(errors.join('\n')).toMatch(/OMC_ENABLE_TOOLS=secrets/);
    expect(errors.join('\n')).not.toMatch(/\n\s+at /);
    expect(process.exitCode).toBe(1);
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

  it('set without --value-file on a non-terminal input reports the error and names --value-file', async () => {
    await run(['set', 'STRIPE_KEY']);
    expect(errors.join('\n')).toMatch(/--value-file/);
    expect(process.exitCode).toBe(1);
  });

  it('list shows the pending requests with their hosts and reason, and prints no control character of the reason', async () => {
    store.requestSecret(store.secretsDir(), { name: 'PENDING_KEY', reason: 'deploy\u001b[2J token', allowedHosts: ['api.example.com'] });
    logged = [];
    await run(['list']);
    const output = logged.join('\n');
    expect(output).toContain('PENDING_KEY');
    expect(output).toContain('api.example.com');
    expect(output).toContain('deploy');
    expect(output).not.toContain('\u001b');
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
