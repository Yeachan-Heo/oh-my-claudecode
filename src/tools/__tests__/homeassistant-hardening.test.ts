import { describe, expect, it } from 'vitest';
import { homeassistantTools } from '../homeassistant-tools.js';

type Result = { isError?: boolean; content: Array<{ text: string }> };

const callService = homeassistantTools.find((tool) => tool.name === 'ha_call_service');
if (!callService) throw new Error('ha_call_service is not registered');

const call = (args: Record<string, unknown>): Promise<Result> =>
  callService.handler(args) as Promise<Result>;

describe('ha_call_service refuses targets and domains it must not reach', () => {
  it('refuses a data.entity_id that is not an entity id, such as all', async () => {
    const result = await call({ domain: 'light', service: 'turn_off', data: { entity_id: 'all' } });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Invalid arguments');
  });

  it.each(['entity_id', 'device_id', 'area_id', 'floor_id', 'label_id'])('refuses a target key %s in data', async (key) => {
    const result = await call({ domain: 'lock', service: 'unlock', data: { [key]: 'ground' } });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('the target goes in entity_id');
  });

  it.each(['script', 'automation', 'homeassistant'])('refuses the %s domain', async (domain) => {
    const result = await call({ domain, service: 'turn_on' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('is blocked');
  });
});
