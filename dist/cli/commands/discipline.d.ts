export type DisciplineAction = "on" | "off" | "status";
/** `omc discipline on|off|status`: writes ~/.omc/discipline.json for on and off, and prints the switch for status. */
export declare function disciplineCommand(action: DisciplineAction, out?: (line: string) => void): number;
