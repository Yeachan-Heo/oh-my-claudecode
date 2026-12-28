/**
 * Home Assistant tools: list and read entities, list services, call a service. Opt-in group `homeassistant`
 * (OMC_ENABLE_TOOLS). The connection comes from HASS_URL and HASS_TOKEN. Service domains that run code on the
 * Home Assistant host are refused, and every result is framed as untrusted output.
 */
import type { ToolDef } from '../mcp/tool-registry.js';
export declare const homeassistantTools: ToolDef[];
