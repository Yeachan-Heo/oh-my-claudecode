/** Ported from openclaw extensions/oc-path/src/oc-path/edit-error.ts (MIT License). */
export class OcPathEditError extends Error {
    reason;
    detail;
    constructor(reason, detail) {
        super(detail ?? reason);
        this.reason = reason;
        this.detail = detail;
        this.name = "OcPathEditError";
    }
}
