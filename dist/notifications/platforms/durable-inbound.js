/**
 * Durable inbound for webhook channels. A verified message is written to the 05a ingress queue before the webhook is
 * answered, so a crash after the 200 cannot lose it. The poll loop later hands each row to the reply path, which is
 * the same path the other chat adapters use.
 */
/** Marks a queue row as an inbound message, so the poll loop does not read it as an injection. */
export const ADAPTER_INBOUND_KIND = "adapter-inbound";
export function isAdapterInboundPayload(payload) {
    return (typeof payload === "object" &&
        payload !== null &&
        payload.kind === ADAPTER_INBOUND_KIND &&
        "message" in payload);
}
/**
 * Handler that stores each message in the queue. It returns only after the row is written; a failed write throws, so
 * the webhook answers with an error and the platform retries.
 */
export function durableInbound(queue, now = Date.now) {
    return (message) => {
        const payload = { kind: ADAPTER_INBOUND_KIND, message };
        queue().enqueue(message.platform, payload, now());
    };
}
