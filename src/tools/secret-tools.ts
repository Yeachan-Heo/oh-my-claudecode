/**
 * Secret MCP tools (group `secrets`, OMC_ENABLE_TOOLS=secrets). They ask for a secret, list the stored ones and delete one.
 * No tool takes a value or returns one: the value is typed by the person on a terminal (`omc secret set NAME`).
 */

import { z } from 'zod';
import * as store from '../../scripts/lib/secret-store.mjs';
import type { ToolDefinition } from './types.js';

function reply(value: unknown, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
  };
}

function failure(error: unknown) {
  return reply({ error: error instanceof Error ? error.message : String(error) }, true);
}

// ============================================================================
// secret_request - Ask for a secret; report its state, never its value
// ============================================================================

export const secretRequestTool: ToolDefinition<{
  name: z.ZodString;
  reason: z.ZodString;
  allowedHosts: z.ZodOptional<z.ZodArray<z.ZodString>>;
}> = {
  name: 'secret_request',
  description: 'Ask for a secret. Replies pending with the command the person runs (omc secret set NAME), or stored with its metadata. Never takes or returns a value.',
  annotations: { readOnlyHint: false, destructiveHint: false },
  schema: {
    name: z.string().describe('Secret name, e.g. STRIPE_KEY'),
    reason: z.string().describe('Why it is needed, one line'),
    allowedHosts: z.array(z.string()).optional().describe('Hosts the value may reach'),
  },
  handler: async (args) => {
    const { name, reason, allowedHosts } = args;
    try {
      return reply(store.requestSecret(store.secretsDir(), { name, reason, allowedHosts }));
    } catch (error) {
      return failure(error);
    }
  },
};

// ============================================================================
// secret_list - Metadata of the stored secrets
// ============================================================================

export const secretListTool: ToolDefinition<Record<string, never>> = {
  name: 'secret_list',
  description: 'List stored secrets: name, kind, hosts, updatedAt. Never values.',
  annotations: { readOnlyHint: true, destructiveHint: false },
  schema: {},
  handler: async () => {
    try {
      return reply(store.listSecrets(store.secretsDir()));
    } catch (error) {
      return failure(error);
    }
  },
};

// ============================================================================
// secret_delete - Remove a stored secret
// ============================================================================

export const secretDeleteTool: ToolDefinition<{
  name: z.ZodString;
}> = {
  name: 'secret_delete',
  description: 'Delete a stored secret by name.',
  annotations: { readOnlyHint: false, destructiveHint: true },
  schema: {
    name: z.string().describe('Secret name'),
  },
  handler: async (args) => {
    const { name } = args;
    try {
      return reply({ name, deleted: store.deleteSecret(store.secretsDir(), name) });
    } catch (error) {
      return failure(error);
    }
  },
};

/** The secret tools, registered by buildOptInTools while the secrets group is enabled. */
export const secretTools = [secretRequestTool, secretListTool, secretDeleteTool];
