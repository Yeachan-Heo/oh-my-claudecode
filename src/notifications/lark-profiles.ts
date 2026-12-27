/**
 * The owner's two Lark apps. "assistant" holds the conversation and event data (OMC_FEISHU_APP_ID); "steward" sends
 * review notifications (OMC_FEISHU_STEWARD_APP_ID). open_ids are per app: a recipient list read with the steward token
 * holds the steward's open_ids, not the assistant's. One app has one event consumer, so the same appId in both
 * profiles is a configuration error.
 */

export interface LarkAppCredentials {
  appId: string;
  appSecret: string;
}

export interface LarkProfiles {
  assistant?: LarkAppCredentials;
  steward?: LarkAppCredentials;
}

export class LarkConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LarkConfigError";
  }
}

/**
 * The steward profile from OMC_FEISHU_STEWARD_APP_ID and OMC_FEISHU_STEWARD_APP_SECRET (both or neither). Throws when
 * the steward appId equals the assistant appId.
 */
export function resolveLarkProfiles(env: NodeJS.ProcessEnv, assistant: LarkAppCredentials | undefined): LarkProfiles {
  const appId = env.OMC_FEISHU_STEWARD_APP_ID?.trim() ?? "";
  const appSecret = env.OMC_FEISHU_STEWARD_APP_SECRET?.trim() ?? "";
  if (appId === "" && appSecret === "") return { assistant };
  if (appId === "" || appSecret === "") {
    throw new LarkConfigError("OMC_FEISHU_STEWARD_APP_ID and OMC_FEISHU_STEWARD_APP_SECRET must be set together");
  }
  if (assistant !== undefined && assistant.appId === appId) {
    throw new LarkConfigError("the steward and assistant apps have the same appId; each needs its own app");
  }
  return { assistant, steward: { appId, appSecret } };
}

/**
 * The app that sends review-notify notifications: the steward when it is configured, otherwise the assistant. It is the only
 * caller; the other notifications still go out from the assistant app.
 */
export function notificationApp(profiles: LarkProfiles): LarkAppCredentials | undefined {
  return profiles.steward ?? profiles.assistant;
}

/** OMC_FEISHU_PROVIDER=1 switches on the Lark provider; every function also needs its own config section. */
export function larkProviderEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.OMC_FEISHU_PROVIDER === "1";
}
