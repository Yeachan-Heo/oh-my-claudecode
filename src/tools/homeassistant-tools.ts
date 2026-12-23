/**
 * Home Assistant tools: list and read entities, list services, call a service. Opt-in group `homeassistant`
 * (OMC_ENABLE_TOOLS). The connection comes from HASS_URL and HASS_TOKEN. Service domains that run code on the
 * Home Assistant host are refused, and every result is framed as untrusted output.
 */

import { z } from 'zod';
import type { ToolDef } from '../mcp/tool-registry.js';
import { haConnection, haRest, type HaConnection } from '../integrations/homeassistant.js';
import { defaultChannelHttp } from '../notifications/channel-transports.js';
import { redactReplyTokens, redactTokens } from '../notifications/redact.js';
import { isOffRecordEgress } from '../../scripts/lib/off-record-gate.mjs';
import { capToolText, frameUntrusted } from './tool-output.js';

const RESULT_CAP_BYTES = 16384;
const BLOCKED_DOMAINS = new Set([
  'shell_command',
  'command_line',
  'python_script',
  'pyscript',
  'hassio',
  'rest_command',
  'script',
  'automation',
  'homeassistant',
]);
/** Keys that name a target. A target goes in the entity_id argument, where it is checked, and not in data. */
const TARGET_KEYS = ['entity_id', 'device_id', 'area_id', 'floor_id', 'label_id'];
const ENTITY_ID = /^[a-z_]+\.[a-z0-9_]+$/;
const NAME = /^[a-z_0-9]+$/;
const NOT_CONFIGURED = 'Home Assistant is not configured: set HASS_TOKEN (a long-lived access token) and HASS_URL.';

interface HaState {
  entity_id: string;
  state: string;
  attributes?: { friendly_name?: unknown };
}

interface HaService {
  domain: string;
  services: Record<string, unknown>;
}

/** Whole words of an object id that make the state a secret. The object id is split at `_`, so keypad and compass stay readable. */
const SECRET_WORDS = ['password', 'passwd', 'pwd', 'secret', 'token', 'credential', 'api_key'];
const HIDDEN_STATE = '****';

/** The state to show: masked when the object id (the part after the dot) names a secret. */
function shownState(entityId: string, state: string): string {
  const object = `_${entityId.split('.')[1] ?? ''}_`;
  return SECRET_WORDS.some((word) => object.includes(`_${word}_`)) ? HIDDEN_STATE : state;
}

type Reply = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

function reply(source: string, text: string, isError: boolean): Reply {
  const meta = { tool: 'homeassistant', source: 'home-assistant' };
  const redacted = capToolText(redactTokens(text, { keyShapes: true }), RESULT_CAP_BYTES);
  return {
    content: [{ type: 'text' as const, text: frameUntrusted(redacted, { ...meta, source }) }],
    ...(isError ? { isError: true } : {}),
  };
}

/** Runs one REST call. Failures become an error reply; the text carries no token. */
async function withConnection(
  source: string,
  run: (conn: HaConnection) => Promise<string>,
): Promise<Reply> {
  const conn = haConnection(process.env);
  if (!conn) return reply(source, NOT_CONFIGURED, true);
  try {
    return reply(source, await run(conn), false);
  } catch (error) {
    return reply(source, error instanceof Error ? error.message : String(error), true);
  }
}

const listEntitiesSchema = {
  domain: z.string().optional().describe('Entity domain, e.g. light, climate, binary_sensor'),
  area: z.string().optional().describe('Area or room name, matched against friendly names'),
};
const getStateSchema = {
  entity_id: z.string().describe('Entity id, e.g. light.living_room'),
};
const listServicesSchema = {
  domain: z.string().optional().describe('Service domain, e.g. light'),
};
const callServiceSchema = {
  domain: z.string().describe('Service domain, e.g. light, climate, cover'),
  service: z.string().describe('Service name, e.g. turn_on, set_temperature'),
  entity_id: z.string().optional().describe('Target entity id'),
  data: z.record(z.string(), z.unknown()).optional().describe('Extra service data as a JSON object'),
};

const listEntities = z.object(listEntitiesSchema);
const getState = z.object(getStateSchema);
const listServices = z.object(listServicesSchema);
const callService = z.object(callServiceSchema);

function invalid(source: string, message: string): Reply {
  return reply(source, `Invalid arguments: ${message}`, true);
}

async function handleListEntities(args: unknown): Promise<Reply> {
  const parsed = listEntities.safeParse(args);
  if (!parsed.success) return invalid('ha_list_entities', 'check domain and area');
  const { domain, area } = parsed.data;
  return withConnection('ha_list_entities', async (conn) => {
    const states = (await haRest(defaultChannelHttp, conn, 'GET', '/api/states')) as HaState[];
    const wanted = area?.toLowerCase();
    const lines = states
      .filter((state) => domain === undefined || state.entity_id.split('.')[0] === domain)
      .filter((state) => {
        if (wanted === undefined) return true;
        const name = typeof state.attributes?.friendly_name === 'string' ? state.attributes.friendly_name : '';
        return name.toLowerCase().includes(wanted);
      })
      // "entity -> state", not "entity: state": redactTokens reads "name: value" as an assignment, so an entity id that
      // holds KEY or PASS (binary_sensor.front_door_keypad) would mask the state after it.
      .map((state) => `${state.entity_id} -> ${shownState(state.entity_id, state.state)}`);
    return lines.length > 0 ? lines.join('\n') : 'No entities match.';
  });
}

async function handleGetState(args: unknown): Promise<Reply> {
  const parsed = getState.safeParse(args);
  if (!parsed.success) return invalid('ha_get_state', 'entity_id is required');
  if (!ENTITY_ID.test(parsed.data.entity_id)) return invalid('ha_get_state', 'entity_id must look like light.kitchen');
  return withConnection('ha_get_state', async (conn) => {
    const state = (await haRest(defaultChannelHttp, conn, 'GET', `/api/states/${parsed.data.entity_id}`)) as HaState;
    return JSON.stringify({ ...state, state: shownState(parsed.data.entity_id, state.state) });
  });
}

async function handleListServices(args: unknown): Promise<Reply> {
  const parsed = listServices.safeParse(args);
  if (!parsed.success) return invalid('ha_list_services', 'check domain');
  const { domain } = parsed.data;
  return withConnection('ha_list_services', async (conn) => {
    const services = (await haRest(defaultChannelHttp, conn, 'GET', '/api/services')) as HaService[];
    const lines = services
      .filter((entry) => domain === undefined || entry.domain === domain)
      .map((entry) => `${entry.domain}: ${Object.keys(entry.services).join(', ')}`);
    return lines.length > 0 ? lines.join('\n') : 'No services match.';
  });
}

/** Masks the reply tokens in every string of the service data, so text the model wrote leaves masked. Keys are kept. */
function redactTextFields(value: unknown): unknown {
  if (typeof value === 'string') return redactReplyTokens(value);
  if (Array.isArray(value)) return value.map(redactTextFields);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactTextFields(entry)]));
  }
  return value;
}

async function handleCallService(args: unknown): Promise<Reply> {
  const parsed = callService.safeParse(args);
  if (!parsed.success) return invalid('ha_call_service', 'domain and service are required');
  // A service call can post a notification or a message on Home Assistant, so an off-record session sends none.
  if (isOffRecordEgress({ sessionId: process.env.CLAUDE_CODE_SESSION_ID })) {
    return reply('ha_call_service', 'Not sent: this session is off-record.', true);
  }
  const { domain, service, entity_id, data } = parsed.data;
  if (!NAME.test(domain) || !NAME.test(service)) return invalid('ha_call_service', 'domain and service are names');
  if (BLOCKED_DOMAINS.has(domain)) return reply('ha_call_service', `Service domain ${domain} is blocked.`, true);
  if (data !== undefined && TARGET_KEYS.some((key) => key in data)) {
    return invalid('ha_call_service', 'the target goes in entity_id, not in data');
  }
  if (entity_id !== undefined && !ENTITY_ID.test(entity_id)) return invalid('ha_call_service', 'entity_id is malformed');
  return withConnection('ha_call_service', async (conn) => {
    const serviceData = data === undefined ? {} : (redactTextFields(data) as Record<string, unknown>);
    const masked = data !== undefined && JSON.stringify(serviceData) !== JSON.stringify(data);
    const body = { ...serviceData, ...(entity_id !== undefined ? { entity_id } : {}) };
    await haRest(defaultChannelHttp, conn, 'POST', `/api/services/${domain}/${service}`, body);
    const note = masked ? ' Some text in the data was masked before sending.' : '';
    return `Called ${domain}.${service}${entity_id !== undefined ? ` on ${entity_id}` : ''}.${note}`;
  });
}

export const homeassistantTools: ToolDef[] = [
  {
    name: 'ha_list_entities',
    description: 'List Home Assistant entities with their states, optionally filtered by domain or area name.',
    annotations: { readOnlyHint: true, openWorldHint: true },
    schema: listEntitiesSchema,
    handler: handleListEntities,
  },
  {
    name: 'ha_get_state',
    description: 'Get one Home Assistant entity state with all its attributes.',
    annotations: { readOnlyHint: true, openWorldHint: true },
    schema: getStateSchema,
    handler: handleGetState,
  },
  {
    name: 'ha_list_services',
    description: 'List Home Assistant services by domain, to see which actions a device accepts.',
    annotations: { readOnlyHint: true, openWorldHint: true },
    schema: listServicesSchema,
    handler: handleListServices,
  },
  {
    name: 'ha_call_service',
    description:
      'Call a Home Assistant service, e.g. light.turn_on on one entity. Code-running domains (shell_command, pyscript, hassio and others) and the script, automation and homeassistant domains are refused.',
    annotations: { openWorldHint: true },
    schema: callServiceSchema,
    handler: handleCallService,
  },
];
