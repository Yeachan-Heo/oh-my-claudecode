/**
 * `omc delivery check --stage review|merge|push` - runs the configured delivery check (OMC_DELIVERY_CHECK_COMMAND)
 * on the current repository, the same way the PreToolUse hook does. Exit code 0 only for an accepted verdict.
 */

import { runDeliveryCheck } from '../../../scripts/lib/delivery-check.mjs';

export const DELIVERY_STAGES = ['review', 'merge', 'push'] as const;
export type DeliveryStage = (typeof DELIVERY_STAGES)[number];

export interface DeliveryCheckOptions {
  stage: string;
  json: boolean;
}

export function deliveryCheckCommand(options: DeliveryCheckOptions): number {
  if (!(DELIVERY_STAGES as readonly string[]).includes(options.stage)) {
    console.error(`Unknown delivery stage "${options.stage}". Use one of: ${DELIVERY_STAGES.join(', ')}.`);
    return 2;
  }
  const result = runDeliveryCheck({
    stage: options.stage,
    cwd: process.cwd(),
    args: [],
    env: process.env,
  });
  if (options.json) {
    console.log(JSON.stringify(result));
  } else {
    console.log(`Delivery check ${result.verdict}${result.reason ? `: ${result.reason}` : ''}`);
  }
  return result.verdict === 'accepted' ? 0 : 1;
}
