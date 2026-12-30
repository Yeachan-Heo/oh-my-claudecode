/**
 * Shared state for the channel operations behind OMC_CHANNELS_OPS=1: the switch and
 * the directory that holds the ingress queue and the observed contacts.
 */
/** True only when OMC_CHANNELS_OPS is exactly "1". Default off. */
export declare function channelOpsEnabled(): boolean;
/** Directory for channel operation files, under the same root as the reply listener state. */
export declare function channelStateDir(): string;
/** The ingress queue file shared by the reply listener and the `omc channel` commands. */
export declare function ingressQueuePath(): string;
