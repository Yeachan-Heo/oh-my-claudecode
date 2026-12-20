/**
 * Types for scripts/lib/council/panel.mjs.
 */

export interface PanelSeat {
  seat: string;
  provider: string;
  persona: string;
}

export interface PanelCalls {
  research: number;
  advice: number;
  critique: number;
  revision: number;
  chair: number;
  ratify: number;
}

export interface PanelPlan {
  goal: string;
  depth: string;
  members: number;
  quorumMin: number;
  seats: PanelSeat[];
  calls: PanelCalls;
  totalCalls: number;
  maxCalls: number;
  exceeded: boolean;
  issues: string[];
}

export interface PanelPlanOptions {
  goal: string;
  depth: string;
  members: number;
  personas: string[];
  providers: string[];
  maxCalls: number;
  researchFirst: boolean;
}

export const GOALS: Record<string, string>;
export const DEPTHS: string[];
export const MEMBER_COUNTS: number[];
export const PERSONAS: Record<string, string>;
export const VETO_ROLES: Set<string>;

export function quorumFor(depth: string): number;

export function planPanel(options: PanelPlanOptions): PanelPlan;
