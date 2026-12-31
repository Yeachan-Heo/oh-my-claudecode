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

/** Major and minor of the card's protocolVersion; 1.0 when the card has none. Throws on a value that is not a version. */
function versionOf(card: { protocolVersion?: unknown; [key: string]: unknown }): { major: number; minor: number } {
  if (card.protocolVersion === undefined) return { major: 1, minor: 0 };
  if (typeof card.protocolVersion !== 'string') {
    throw new Error('agent card protocolVersion must be a string');
  }
  const match = /^(\d+)\.(\d+)(?:\.\d+)?$/.exec(card.protocolVersion);
  if (!match) {
    throw new Error(`agent card protocolVersion "${card.protocolVersion}" is not a version (expected like 1.0)`);
  }
  return { major: Number(match[1]), minor: Number(match[2]) };
}

export function rpcMethods(card: { protocolVersion?: unknown; [key: string]: unknown }): RpcMethods {
  return versionOf(card).major >= 1 ? V1_METHODS : LEGACY_METHODS;
}

/**
 * The A2A-Version header of a request to this card: Major.Minor of its protocolVersion, 1.0 when the card has none.
 * Undefined for a pre-1.0 card, whose requests carry no header.
 */
export function a2aVersionHeader(card: { protocolVersion?: unknown; [key: string]: unknown }): string | undefined {
  const { major, minor } = versionOf(card);
  return major >= 1 ? `${major}.${minor}` : undefined;
}
