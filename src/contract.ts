export type Route = { provider: string; model: string; reasoningEffort?: string };
export type Choice =
  | { kind: "current" }
  | { kind: "custom"; provider?: string; model?: string; reasoningEffort?: string };
export type Source = "temporary" | "session" | "global" | "current";
export interface Preferences {
  confirmed: boolean;
  global: Choice;
  session?: Choice;
  temporary?: Choice;
}
export type Phase = "entering" | "planning" | "restoring" | "blocked";
export interface Cycle {
  id: string;
  phase: Phase;
  base: Route;
  plan: Route;
  source: Source;
  callId?: string;
  reason?: string;
  direction?: "enter" | "exit";
}
export interface ModelOption {
  provider: string;
  model: string;
  label: string;
  efforts: string[];
}
export interface View extends Preferences {
  active: boolean;
  running: boolean;
  current?: Route;
  cycle?: Cycle;
  problem?: string;
  models?: ModelOption[];
}
export type Recovery = "retry" | "current" | "choose" | "cancel" | "review";
export type Action =
  | { action: "state" | "catalog" }
  | {
      action: "save";
      scope: "global" | "session" | "temporary";
      choice: Choice | null;
      confirm?: boolean;
    }
  | { action: "check" }
  | { action: "verify" | "rollback" | "commit"; ticket: string }
  | { action: "recover"; operation: Recovery; route?: Route; cycleId?: string; confirm?: boolean };
export type Reply = View & { ticket?: string };
export const endpoint = "/api/plan-model/v1";
export function effective(p: Preferences): { choice: Choice; source: Source } {
  if (p.temporary) return { choice: p.temporary, source: "temporary" };
  if (p.session) return { choice: p.session, source: "session" };
  return { choice: p.global, source: p.global.kind === "current" ? "current" : "global" };
}
export function target(base: Route, choice: Choice): Route {
  if (choice.kind === "current") return { ...base };
  return {
    provider: choice.provider ?? base.provider,
    model: choice.model ?? base.model,
    ...(choice.reasoningEffort ? { reasoningEffort: choice.reasoningEffort } : {}),
  };
}
export function same(a?: Route, b?: Route): boolean {
  return (
    !!a &&
    !!b &&
    a.provider === b.provider &&
    a.model === b.model &&
    a.reasoningEffort === b.reasoningEffort
  );
}
