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
export declare function rpcMethods(card: {
    protocolVersion?: unknown;
    [key: string]: unknown;
}): RpcMethods;
