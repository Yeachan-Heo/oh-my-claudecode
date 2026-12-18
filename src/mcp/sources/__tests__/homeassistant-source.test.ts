import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChannelEvent, ChannelSourceContext } from '../../channel-sources.js';
import {
  CooldownGate,
  formatChange,
  parseHaFilters,
  runHomeassistantSource,
  shouldWatch,
  wsUrl,
} from '../homeassistant.js';
import { startHomeassistantStub, type HomeassistantStub, type StubState } from './fixtures/homeassistant-stub.js';

const TOKEN = 'source-test-token';
const WS_AVAILABLE = typeof WebSocket !== 'undefined';

function state(entityId: string, value: string, attributes: Record<string, unknown> = {}): StubState {
  return { entity_id: entityId, state: value, attributes };
}

/** A source context that records what the source emits. */
function fakeContext(url: string): { ctx: ChannelSourceContext; events: ChannelEvent[]; abort: () => void } {
  const events: ChannelEvent[] = [];
  const controller = new AbortController();
  const ctx: ChannelSourceContext = {
    omcRoot: '/tmp/omc-ha-test',
    server: {} as Server,
    signal: controller.signal,
    emit: async (event) => {
      events.push(event);
      return true;
    },
    registerTool: () => {},
  };
  expect(url).toMatch(/^http:/);
  return { ctx, events, abort: () => controller.abort() };
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('filters', () => {
  it('reads the watch and ignore lists and the cooldown with its 30 s default', () => {
    const filters = parseHaFilters({ OMC_HA_WATCH_DOMAINS: 'climate, light', OMC_HA_IGNORE_ENTITIES: 'sensor.uptime' });
    expect([...filters.domains]).toEqual(['climate', 'light']);
    expect([...filters.ignore]).toEqual(['sensor.uptime']);
    expect(filters.cooldownMs).toBe(30_000);
  });

  it('passes nothing without a watch filter, so the default source emits no events', () => {
    const filters = parseHaFilters({});
    expect(shouldWatch('climate.t', filters)).toBe(false);
  });

  it('drops an ignored entity even when every entity is watched', () => {
    const filters = parseHaFilters({ OMC_HA_WATCH_ALL: '1', OMC_HA_IGNORE_ENTITIES: 'sensor.uptime' });
    expect(shouldWatch('sensor.uptime', filters)).toBe(false);
    expect(shouldWatch('sensor.cpu', filters)).toBe(true);
  });

  it('admits an entity by domain or by entity id', () => {
    const filters = parseHaFilters({ OMC_HA_WATCH_DOMAINS: 'climate', OMC_HA_WATCH_ENTITIES: 'light.hall' });
    expect(shouldWatch('climate.t', filters)).toBe(true);
    expect(shouldWatch('light.hall', filters)).toBe(true);
    expect(shouldWatch('light.kitchen', filters)).toBe(false);
  });
});

describe('cooldown', () => {
  it('admits the first event and drops a second one 5 s later, then admits again after the window', () => {
    const gate = new CooldownGate(30_000);
    expect(gate.admit('climate.t', 0)).toBe(true);
    expect(gate.admit('climate.t', 5_000)).toBe(false);
    expect(gate.admit('climate.t', 31_000)).toBe(true);
  });

  it('keeps the cooldown per entity', () => {
    const gate = new CooldownGate(30_000);
    expect(gate.admit('climate.t', 0)).toBe(true);
    expect(gate.admit('light.hall', 1_000)).toBe(true);
  });
});

describe('formatChange', () => {
  it('describes climate changes with the HVAC mode and the temperatures', () => {
    const text = formatChange(
      state('climate.t', 'off', { friendly_name: 'Thermostat', current_temperature: 21, temperature: 23 }),
      state('climate.t', 'heat', { friendly_name: 'Thermostat', current_temperature: 21, temperature: 23 }),
    );
    expect(text).toBe("Thermostat: HVAC mode changed from 'off' to 'heat' (current: 21, target: 23)");
  });

  it('describes binary sensors as triggered and cleared', () => {
    expect(formatChange(state('binary_sensor.door', 'off'), state('binary_sensor.door', 'on'))).toContain('triggered');
    expect(formatChange(state('binary_sensor.door', 'on'), state('binary_sensor.door', 'off'))).toContain('cleared');
  });

  it('describes switches as turned on and off', () => {
    expect(formatChange(state('switch.a', 'off'), state('switch.a', 'on'))).toContain('turned on');
  });

  it('describes sensors with their unit', () => {
    const text = formatChange(
      state('sensor.t', '21', { unit_of_measurement: '°C' }),
      state('sensor.t', '22', { unit_of_measurement: '°C' }),
    );
    expect(text).toContain('changed from 21°C to 22°C');
  });

  it('describes other domains with the old and new state', () => {
    expect(formatChange(state('cover.g', 'open'), state('cover.g', 'closed'))).toContain("changed from 'open' to 'closed'");
  });
});

describe('wsUrl', () => {
  it('maps the HTTP base URL to the WebSocket endpoint', () => {
    expect(wsUrl('http://homeassistant.local:8123')).toBe('ws://homeassistant.local:8123/api/websocket');
    expect(wsUrl('https://ha.example')).toBe('wss://ha.example/api/websocket');
  });
});

describe('source start', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('refuses to start without a global WebSocket and says which Node version is needed', async () => {
    vi.stubGlobal('WebSocket', undefined);
    const { ctx } = fakeContext('http://127.0.0.1:1');
    await expect(runHomeassistantSource(ctx, { HASS_TOKEN: TOKEN })).rejects.toThrow(/Node 22/);
  });
});

describe.skipIf(!WS_AVAILABLE)('source over WebSocket', () => {
  it('sends one event for two climate changes 5 s apart with a 30 s cooldown', async () => {
    const stub = await startHomeassistantStub(TOKEN);
    const { ctx, events, abort } = fakeContext(stub.httpUrl);
    try {
      const running = runHomeassistantSource(ctx, {
        HASS_URL: stub.httpUrl,
        HASS_TOKEN: TOKEN,
        OMC_HA_WATCH_DOMAINS: 'climate',
        OMC_HA_COOLDOWN_SECONDS: '30',
      });
      await waitFor(() => stub.messages.some((message) => message.type === 'subscribe_events'));
      const data = (value: string) => ({
        entity_id: 'climate.t',
        old_state: state('climate.t', 'off'),
        new_state: state('climate.t', value, { friendly_name: 'Thermostat' }),
      });
      stub.emitStateChanged(data('heat'));
      stub.emitStateChanged(data('cool'));
      await waitFor(() => events.length >= 1);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(events).toHaveLength(1);
      expect(events[0].meta).toMatchObject({ entity_id: 'climate.t' });
      abort();
      await running;
    } finally {
      abort();
      await stub.close();
    }
  }, 20_000);

  it('sends no event for an ignored entity', async () => {
    const stub = await startHomeassistantStub(TOKEN);
    const { ctx, events, abort } = fakeContext(stub.httpUrl);
    try {
      const running = runHomeassistantSource(ctx, {
        HASS_URL: stub.httpUrl,
        HASS_TOKEN: TOKEN,
        OMC_HA_WATCH_ALL: '1',
        OMC_HA_IGNORE_ENTITIES: 'sensor.uptime',
      });
      await waitFor(() => stub.messages.some((message) => message.type === 'subscribe_events'));
      stub.emitStateChanged({
        entity_id: 'sensor.uptime',
        old_state: state('sensor.uptime', '1'),
        new_state: state('sensor.uptime', '2'),
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(events).toHaveLength(0);
      abort();
      await running;
    } finally {
      abort();
      await stub.close();
    }
  }, 20_000);

  it('reconnects 5 s after a dropped connection', async () => {
    const stub = await startHomeassistantStub(TOKEN);
    const { ctx, abort } = fakeContext(stub.httpUrl);
    try {
      const running = runHomeassistantSource(ctx, { HASS_URL: stub.httpUrl, HASS_TOKEN: TOKEN, OMC_HA_WATCH_ALL: '1' });
      await waitFor(() => stub.connections === 1 && stub.messages.some((m) => m.type === 'subscribe_events'));
      stub.dropAll();
      await waitFor(() => stub.connections === 2, 15_000);
      expect(stub.messages.filter((m) => m.type === 'auth')).toHaveLength(2);
      abort();
      await running;
    } finally {
      abort();
      await stub.close();
    }
  }, 25_000);
});
