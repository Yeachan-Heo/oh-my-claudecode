/**
 * `omc delivery check --stage review|merge|push` - runs the configured delivery check (OMC_DELIVERY_CHECK_COMMAND)
 * on the current repository, the same way the PreToolUse hook does. Exit code 0 only for an accepted verdict.
 */
export declare const DELIVERY_STAGES: readonly ["review", "merge", "push"];
export type DeliveryStage = (typeof DELIVERY_STAGES)[number];
export interface DeliveryCheckOptions {
    stage: string;
    json: boolean;
}
export declare function deliveryCheckCommand(options: DeliveryCheckOptions): number;
