/**
 * The OMC features that `omc features list|enable|disable` shows and switches. Each entry names one OMC_* switch in the
 * user's settings.json `env` and the two values that turn the feature on and off. A feature whose switch is not in
 * this table cannot be switched from the CLI; a change that adds a switch adds its entry here.
 */
export interface FeatureSwitch {
  /** The name used on the command line: `omc features enable <id>`. */
  readonly id: string;
  /** The settings.json `env` name that holds the switch. */
  readonly env: string;
  /** The value that turns the feature on. */
  readonly on: string;
  /** The value that turns the feature off. */
  readonly off: string;
  /** One line for `omc features list`. */
  readonly summary: string;
}

export const FEATURE_REGISTRY: readonly FeatureSwitch[] = Object.freeze([
  Object.freeze({
    id: 'auto-check',
    env: 'OMC_AUTO_CHECK',
    on: '1',
    off: '0',
    summary: 'Run the lint of an edited file after each edit and send failures back to the agent.',
  }),
  Object.freeze({
    id: 'auto-checkpoint',
    env: 'OMC_AUTO_CHECKPOINT',
    on: '1',
    off: '0',
    summary: 'Record a checkpoint of the working tree when each turn starts.',
  }),
  Object.freeze({
    id: 'redact-tool-output',
    env: 'OMC_REDACT_TOOL_OUTPUT',
    on: '1',
    off: '0',
    summary: 'Mask credentials in tool output before the model reads it.',
  }),
  Object.freeze({
    id: 'recover',
    env: 'OMC_RECOVER',
    on: '1',
    off: '0',
    summary: 'Record the sessions an interruption stops, for `omc recover`.',
  }),
]);
