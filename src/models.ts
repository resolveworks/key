// The model domain: the models each role defaults to, and the shortlist it cycles through.

import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { defineDoc, type ModelRef } from "@earendil-works/pi-durable";

/** The roles a session configures models for, root first. */
export const ROLES = ["root", "worker", "researcher"] as const;

export type Role = (typeof ROLES)[number];

/** One role's models: the shortlist it cycles through, and the default a new conversation starts
 * on. The default need not belong to the shortlist. */
export type RoleModel = {
  readonly scope: ModelRef[];
  readonly default?: ModelRef;
};

/** Configured role models; a role that was never configured is absent. */
export type RoleModels = Partial<Record<Role, RoleModel>>;

/** A resolved model and its effective thinking level. */
export type ModelConfiguration = {
  readonly model: ModelRef;
  readonly thinkingLevel: ModelThinkingLevel;
};

/** What `/model` lists: one model of a configured provider. */
export type ModelInfo = {
  readonly provider: string;
  readonly id: string;
  readonly name: string;
  readonly contextWindow: number;
  /** The main role's effective startup thinking level on this model. */
  readonly thinkingLevel: ModelThinkingLevel;
};

export const RoleModelsDoc = defineDoc<RoleModels>({
  kind: "key.model-roles",
  version: 1,
  scope: "session",
  initial: () => ({}),
  // Changed rarely and tiny: store each change as a base, never a long delta chain.
  checkpointWhen: () => true,
});

/** The name a role goes by where people read it: the root conversation is main. */
export function roleLabel(role: Role): string {
  return role === "root" ? "main" : role;
}

/** One model's identity within a scope, NUL-separated so no provider or ID can alias another. */
export function modelKey(ref: ModelRef): string {
  return `${ref.provider}\u0000${ref.modelId}`;
}

/** Canonical `provider/model-id`, as the API and transcripts name a model. */
export function modelName(ref: ModelRef): string {
  return `${ref.provider}/${ref.modelId}`;
}

/** Reject a scope that lists the same model twice. An empty scope is a valid saved shortlist. */
export function assertScope(scope: readonly ModelRef[]): void {
  const seen = new Set<string>();
  for (const ref of scope) {
    const key = modelKey(ref);
    if (seen.has(key)) throw new Error(`model scope lists ${modelName(ref)} twice`);
    seen.add(key);
  }
}

/** The role's configured default; a role without one points at the command that sets it. */
export function roleDefault(role: Role, models: RoleModels): ModelRef {
  const ref = models[role]?.default;
  if (ref === undefined) throw new Error(`no model for role ${role}: set one with /model`);
  return ref;
}

/** Step through the shortlist in scope order, wrapping. A current model outside it enters at the
 * first model going forward or the last going backward; one model is its own neighbour. */
export function nextInScope(
  scope: readonly ModelRef[],
  current: ModelRef | undefined,
  direction: "forward" | "backward",
): ModelRef {
  assertScope(scope);
  if (scope.length === 0) throw new Error("model scope is empty");
  const step = direction === "forward" ? 1 : -1;
  const index =
    current === undefined
      ? -1
      : scope.findIndex((member) => modelKey(member) === modelKey(current));
  if (index < 0) return direction === "forward" ? scope[0] : scope[scope.length - 1];
  return scope[(index + step + scope.length) % scope.length];
}
