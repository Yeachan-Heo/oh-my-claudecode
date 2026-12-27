// @ts-expect-error the discipline core is a standalone hook-safe JavaScript module
import { disciplineOn, writeDisciplineConfig } from "../../../scripts/lib/discipline.mjs";

export type DisciplineAction = "on" | "off" | "status";

/** `omc discipline on|off|status`: writes ~/.omc/discipline.json for on and off, and prints the switch for status. */
export function disciplineCommand(action: DisciplineAction, out: (line: string) => void = console.log): number {
  if (action === "status") {
    const env = process.env.OMC_DISCIPLINE;
    const note = env !== undefined && env.trim() !== "" ? ` (OMC_DISCIPLINE=${env} decides)` : "";
    out(`Discipline mode: ${disciplineOn() ? "ON" : "OFF"}${note}`);
    return 0;
  }
  const file = writeDisciplineConfig(action === "on") as string;
  out(`Discipline mode ${action === "on" ? "ON" : "OFF"}: ${file}`);
  return 0;
}
