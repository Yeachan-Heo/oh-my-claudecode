/** One result of a policy check. The matched value is never copied into a finding; `ocPath` names where it sits. */
export interface PolicyFinding {
    checkId: string;
    message: string;
    /** Path of the value in its source: `<source>:<dotted path>`, for example `settings.local:permissions.defaultMode`. */
    ocPath: string;
    /** What to do about it; never empty. */
    fixHint: string;
}
