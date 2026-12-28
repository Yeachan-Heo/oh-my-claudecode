/**
 * JSON-RPC method names for a remote agent, chosen from its card's
 * protocolVersion. Pre-1.0 cards use the message/* and tasks/* names; 1.0 and
 * a card without the field use SendMessage, GetTask and CancelTask.
 */

export interface RpcMethods {
  send: string;
  get: string;
  cancel: string;
}

const LEGACY_METHODS: RpcMethods = { send: 'message/send', get: 'tasks/get', cancel: 'tasks/cancel' };
const V1_METHODS: RpcMethods = { send: 'SendMessage', get: 'GetTask', cancel: 'CancelTask' };

export function rpcMethods(card: { protocolVersion?: unknown; [key: string]: unknown }): RpcMethods {
  if (card.protocolVersion === undefined) return V1_METHODS;
  if (typeof card.protocolVersion !== 'string') {
    throw new Error('agent card protocolVersion must be a string');
  }
  const match = /^(\d+)\.(\d+)(?:\.\d+)?$/.exec(card.protocolVersion);
  if (!match) {
    throw new Error(`agent card protocolVersion "${card.protocolVersion}" is not a version (expected like 1.0)`);
  }
  const major = Number(match[1]);
  return major >= 1 ? V1_METHODS : LEGACY_METHODS;
}
