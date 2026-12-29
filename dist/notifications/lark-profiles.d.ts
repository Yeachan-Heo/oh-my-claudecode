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
export declare class LarkConfigError extends Error {
    constructor(message: string);
}
/**
 * The steward profile from OMC_FEISHU_STEWARD_APP_ID and OMC_FEISHU_STEWARD_APP_SECRET (both or neither). Throws when
 * the steward appId equals the assistant appId.
 */
export declare function resolveLarkProfiles(env: NodeJS.ProcessEnv, assistant: LarkAppCredentials | undefined): LarkProfiles;
/**
 * The app that sends review-notify notifications: the steward when it is configured, otherwise the assistant. It is the only
 * caller; the other notifications still go out from the assistant app.
 */
export declare function notificationApp(profiles: LarkProfiles): LarkAppCredentials | undefined;
/** OMC_FEISHU_PROVIDER=1 switches on the Lark provider; every function also needs its own config section. */
export declare function larkProviderEnabled(env: NodeJS.ProcessEnv): boolean;
