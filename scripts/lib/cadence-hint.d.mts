export interface CadenceWindow {
  calls: number;
  progress: boolean;
}

export interface CadenceHint {
  class: "blocked" | "active_work" | "thin_progress" | "material_progress" | "unknown";
  action: "wait" | "widen" | "keep";
  level: "effect" | "delivery" | "authority";
  codes: string[];
}

export declare const CADENCE_WINDOW: number;
export declare const THIN_STREAK: number;

export declare function trailingThinStreak(series: readonly CadenceWindow[]): number;

export declare function cadenceHint(input?: {
  series?: readonly CadenceWindow[];
  openTodos?: number | null;
  agentsRunning?: boolean;
  gatesOpen?: boolean;
}): CadenceHint;
