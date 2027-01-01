/** An environment: a process environment or a record of variables, with unset ones undefined. */
export type AlertEnv = Readonly<Record<string, string | undefined>>;

/** The chat switches that turn a platform on: the five built-in platforms and the switch of every built-in adapter. */
export declare const CHAT_SWITCHES: readonly string[];

/**
 * The value of OMC_WORKER_ALERT_LEAD for the workers the lead starts. Undefined when OMC_NOTIFY is 0. With no switch set to 1, the
 * value stored at launch is returned, or undefined.
 */
export declare function leadAlertSettings(env: AlertEnv): string | undefined;

/**
 * The variables a worker process gets at start for its alert: OMC_WORKER_ALERT_ENV, from the chat variables of paneEnv, then those
 * of readSettingsEnv(), then the lead's settings. Empty when launchEnv has no valid OMC_WORKER_ALERT_LEAD; readSettingsEnv is not called then.
 */
export declare function workerAlertSpawnEnv(
  launchEnv: AlertEnv,
  paneEnv: AlertEnv,
  readSettingsEnv: () => AlertEnv,
): Record<string, string>;

/** A copy of env with the variables it does not have filled from OMC_WORKER_ALERT_ENV. A malformed value fills nothing. */
export declare function withWorkerAlertEnv(env: AlertEnv): Record<string, string | undefined>;
