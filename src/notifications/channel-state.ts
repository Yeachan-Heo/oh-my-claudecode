/**
 * Shared state for the channel operations behind OMC_CHANNELS_OPS=1: the switch and
 * the directory that holds the ingress queue and the observed contacts.
 */

import { join } from "path";
import { getGlobalOmcStateRoot } from "../utils/paths.js";

/** True only when OMC_CHANNELS_OPS is exactly "1". Default off. */
export function channelOpsEnabled(): boolean {
  return process.env.OMC_CHANNELS_OPS === "1";
}

/** Directory for channel operation files, under the same root as the reply listener state. */
export function channelStateDir(): string {
  return join(getGlobalOmcStateRoot(), "channels");
}

/** The ingress queue file shared by the reply listener and the `omc channel` commands. */
export function ingressQueuePath(): string {
  return join(channelStateDir(), "ingress.sqlite");
}
