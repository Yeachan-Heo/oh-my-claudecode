// @ts-expect-error the discipline core is a standalone hook-safe JavaScript module
import { disciplineOn, writeDisciplineConfig } from "../../../scripts/lib/discipline.mjs";
/** `omc discipline on|off|status`: writes ~/.omc/discipline.json for on and off, and prints the switch for status. */
export function disciplineCommand(action, out = console.log) {
    if (action === "status") {
        const env = process.env.OMC_DISCIPLINE;
        const note = env !== undefined && env.trim() !== "" ? ` (OMC_DISCIPLINE=${env} decides)` : "";
        out(`Discipline mode: ${disciplineOn() ? "ON" : "OFF"}${note}`);
        return 0;
    }
    const file = writeDisciplineConfig(action === "on");
    out(`Discipline mode ${action === "on" ? "ON" : "OFF"}: ${file}`);
    return 0;
}
