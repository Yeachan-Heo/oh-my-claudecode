/**
 * `omc delivery check --stage review|merge|push` - runs the configured delivery check (OMC_DELIVERY_CHECK_COMMAND)
 * on the current repository, the same way the PreToolUse hook does. Exit code 0 only for an accepted verdict.
 */
import { runDeliveryCheck } from '../../../scripts/lib/delivery-check.mjs';
export const DELIVERY_STAGES = ['review', 'merge', 'push'];
export function deliveryCheckCommand(options) {
    if (!DELIVERY_STAGES.includes(options.stage)) {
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
    }
    else {
        console.log(`Delivery check ${result.verdict}${result.reason ? `: ${result.reason}` : ''}`);
    }
    return result.verdict === 'accepted' ? 0 : 1;
}
