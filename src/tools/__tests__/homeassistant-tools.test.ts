import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setOffRecord } from '../../../scripts/lib/off-record-gate.mjs';
import { startHomeassistantStub, type HomeassistantStub } from '../../mcp/sources/__tests__/fixtures/homeassistant-stub.js';
import { homeassistantTools } from '../homeassistant-tools.js';
import { runChannelAction } from '../../notifications/channel-actions.js';
import { defaultChannelHttp } from '../../notifications/channel-transports.js';
import { buildOptInTools } from '../opt-in-tools.js';

const TOKEN = 'test-long-lived-token';
const BLOCKED = ['shell_command', 'command_line', 'python_script', 'pyscript', 'hassio', 'rest_command'];

let stub: HomeassistantStub;
let savedUrl: string | undefined;
let savedToken: string | undefined;

beforeAll(async () => {
  stub = await startHomeassistantStub(TOKEN);
  savedUrl = process.env.HASS_URL;
  savedToken = process.env.HASS_TOKEN;
  process.env.HASS_URL = stub.httpUrl;
  process.env.HASS_TOKEN = TOKEN;
});

afterAll(async () => {
  if (savedUrl === undefined) delete process.env.HASS_URL;
  else process.env.HASS_URL = savedUrl;
  if (savedToken === undefined) delete process.env.HASS_TOKEN;
  else process.env.HASS_TOKEN = savedToken;
  await stub.close();
});

beforeEach(() => {
  stub.rest.length = 0;
  stub.states = [
    { entity_id: 'light.kitchen', state: 'on', attributes: { friendly_name: 'Kitchen light' } },
    { entity_id: 'climate.t', state: 'heat', attributes: { friendly_name: 'Thermostat', temperature: 22 } },
  ];
});

function tool(name: string) {
  const found = homeassistantTools.find((entry) => entry.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
}

function call(name: string, args: Record<string, unknown>) {
  return tool(name).handler(args) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
}

describe('ha_call_service', () => {
  it.each(BLOCKED)('refuses the %s domain without reaching the server', async (domain) => {
    const result = await call('ha_call_service', { domain, service: 'run' });
    expect(result.isError).toBe(true);
    expect(stub.rest).toHaveLength(0);
  });

  it('refuses an entity_id that does not match the pattern', async () => {
    const result = await call('ha_call_service', { domain: 'light', service: 'turn_on', entity_id: 'light.a; x' });
    expect(result.isError).toBe(true);
    expect(stub.rest).toHaveLength(0);
  });

  it('posts one turn_on with the entity_id body and the bearer token', async () => {
    const result = await call('ha_call_service', { domain: 'light', service: 'turn_on', entity_id: 'light.a' });
    expect(result.isError).toBeFalsy();
    expect(stub.rest).toHaveLength(1);
    expect(stub.rest[0]).toMatchObject({
      method: 'POST',
      path: '/api/services/light/turn_on',
      auth: `Bearer ${TOKEN}`,
      body: { entity_id: 'light.a' },
    });
  });

  it('refuses a call in an off-record session and reaches no server', async () => {
    const logDir = mkdtempSync(join(tmpdir(), 'omc-ha-off-record-'));
    vi.stubEnv('OMC_OFF_RECORD', '1');
    vi.stubEnv('OMC_JEV_LOG_DIR', logDir);
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'ha-session');
    try {
      expect(setOffRecord({ sessionId: 'ha-session', offRecord: true })).toBe(true);
      const result = await call('ha_call_service', { domain: 'light', service: 'turn_on', entity_id: 'light.a' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('off-record');
      expect(stub.rest).toHaveLength(0);
    } finally {
      vi.unstubAllEnvs();
      rmSync(logDir, { recursive: true, force: true });
    }
  });

  it('masks reply tokens in the text fields of data before the call leaves', async () => {
    const secret = 'abcdefghijklmnopqrstuvwxyz012345';
    await call('ha_call_service', {
      domain: 'persistent_notification',
      service: 'create',
      data: { message: `use Bearer ${secret} now`, title: 'OMC' },
    });
    expect(stub.rest).toHaveLength(1);
    expect(JSON.stringify(stub.rest[0].body)).not.toContain(secret);
    expect(stub.rest[0].body).toMatchObject({ title: 'OMC' });
  });

  it('masks reply tokens in objects nested inside arrays of data and says so in the reply', async () => {
    const secret = 'abcdefghijklmnopqrstuvwxyz012345';
    const result = await call('ha_call_service', {
      domain: 'persistent_notification',
      service: 'create',
      data: { items: [{ nested: { message: `use Bearer ${secret} now` } }] },
    });
    expect(stub.rest).toHaveLength(1);
    expect(JSON.stringify(stub.rest[0].body)).not.toContain(secret);
    expect(result.content[0].text).toContain('masked before sending');
  });

  it('merges data into the body', async () => {
    await call('ha_call_service', {
      domain: 'climate',
      service: 'set_temperature',
      entity_id: 'climate.t',
      data: { temperature: 21 },
    });
    expect(stub.rest[0].body).toEqual({ entity_id: 'climate.t', temperature: 21 });
  });
});

describe('read tools', () => {
  it('lists entities filtered by domain', async () => {
    const result = await call('ha_list_entities', { domain: 'light' });
    expect(result.content[0].text).toContain('light.kitchen');
    expect(result.content[0].text).not.toContain('climate.t');
    expect(stub.rest[0].path).toBe('/api/states');
  });

  it('returns one entity state with its attributes', async () => {
    const result = await call('ha_get_state', { entity_id: 'climate.t' });
    expect(result.content[0].text).toContain('"temperature":22');
    expect(stub.rest[0].path).toBe('/api/states/climate.t');
  });

  it('lists a state whose entity id holds KEY or PASS, and still masks a secret in a state', async () => {
    stub.states = [
      { entity_id: 'binary_sensor.front_door_keypad', state: 'off', attributes: {} },
      { entity_id: 'sensor.compass', state: '120', attributes: {} },
      { entity_id: 'sensor.api', state: 'token=abcdef123456', attributes: {} },
    ];
    const text = (await call('ha_list_entities', {})).content[0].text;
    expect(text).toContain('binary_sensor.front_door_keypad -> off');
    expect(text).toContain('sensor.compass -> 120');
    expect(text).toContain('sensor.api -> token=****');
    expect(text).not.toContain('abcdef123456');
  });

  it('masks the state of an entity whose object id names a secret, in the list and in ha_get_state', async () => {
    stub.states = [
      { entity_id: 'input_text.wifi_password', state: 'hunter2', attributes: {} },
      { entity_id: 'input_text.api_key_value', state: 'plainvalue42', attributes: {} },
      { entity_id: 'binary_sensor.front_door_keypad', state: 'off', attributes: {} },
    ];
    const text = (await call('ha_list_entities', {})).content[0].text;
    expect(text).toContain('input_text.wifi_password -> ****');
    expect(text).toContain('input_text.api_key_value -> ****');
    expect(text).toContain('binary_sensor.front_door_keypad -> off');
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('plainvalue42');
    const state = (await call('ha_get_state', { entity_id: 'input_text.wifi_password' })).content[0].text;
    expect(state).toContain('input_text.wifi_password');
    expect(state).toContain('****');
    expect(state).not.toContain('hunter2');
  });

  it('lists services of one domain', async () => {
    const result = await call('ha_list_services', { domain: 'light' });
    expect(result.content[0].text).toContain('turn_on');
    expect(stub.rest[0].path).toBe('/api/services');
  });

  it('reports a rejected token as an error without the token', async () => {
    process.env.HASS_TOKEN = 'wrong-token';
    try {
      const result = await call('ha_get_state', { entity_id: 'light.kitchen' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).not.toContain('wrong-token');
    } finally {
      process.env.HASS_TOKEN = TOKEN;
    }
  });
});

describe('message_channel to homeassistant', () => {
  beforeEach(() => {
    process.env.OMC_HOMEASSISTANT = '1';
  });
  afterEach(() => {
    delete process.env.OMC_HOMEASSISTANT;
  });

  it('creates a persistent notification titled OMC', async () => {
    const result = await runChannelAction(
      { action: 'send', channel: 'homeassistant', message: 'door closed' },
      { config: null, http: defaultChannelHttp },
    );
    expect(result).toBe('sent');
    expect(stub.rest[0]).toMatchObject({
      method: 'POST',
      path: '/api/services/persistent_notification/create',
      body: { title: 'OMC', message: 'door closed' },
    });
  });
});

describe('the homeassistant group switch', () => {
  const haNames = (env: NodeJS.ProcessEnv): string[] =>
    buildOptInTools(env)
      .map((tool) => tool.name)
      .filter((name) => name.startsWith('ha_'))
      .sort();

  it('registers the four ha_ tools with OMC_HOMEASSISTANT=1', () => {
    expect(haNames({ OMC_HOMEASSISTANT: '1' })).toEqual([
      'ha_call_service',
      'ha_get_state',
      'ha_list_entities',
      'ha_list_services',
    ]);
  });

  it('registers none with OMC_HOMEASSISTANT=1 when OMC_DISABLE_TOOLS names the group', () => {
    expect(haNames({ OMC_HOMEASSISTANT: '1', OMC_DISABLE_TOOLS: 'homeassistant' })).toEqual([]);
  });

  it('registers none without a switch', () => {
    expect(haNames({})).toEqual([]);
  });
});
