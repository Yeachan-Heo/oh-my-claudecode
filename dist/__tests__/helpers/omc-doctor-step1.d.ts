export declare const versionCommand = "step1";
export type Profile = {
    plugins?: Record<string, unknown> | ((dir: string) => Record<string, unknown>);
    platform?: string;
    casefold?: boolean;
    raw?: string;
    cache?: Record<string, string[]>;
    clone?: Record<string, string>;
    env?: (dir: string) => Record<string, string>;
    setup?: (dir: string) => void;
};
export declare function step1(profile: Profile): Record<string, string>;
export declare function step1Blocks(profile: Profile): Record<string, string>[];
//# sourceMappingURL=omc-doctor-step1.d.ts.map