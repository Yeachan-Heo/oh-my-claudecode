/**
 * `omc model-cost` - cost per model from CodexBar's local cost report.
 *
 * Port of skills/model-usage/scripts/model_usage.py from openclaw (MIT licence): the same choice of the current model
 * (the largest model of the latest day that names one), the same cost coercion (numbers and numeric strings only) and the
 * same text and JSON output. The report comes from `codexbar cost --format json --provider <provider>`, or from a file (or
 * stdin) with --input. The command is off unless OMC_MODEL_COST=1.
 */
export interface ModelCostOptions {
    provider?: string;
    mode?: string;
    model?: string;
    days?: number;
    format?: string;
    pretty?: boolean;
    input?: string;
}
/** `omc model-cost`: prints the cost per model; exit code 2 for a usage problem or no data, 1 when the report cannot be read. */
export declare function modelCostCommand(options: ModelCostOptions): Promise<number>;
