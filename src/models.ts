// The model domain: the models each role runs, and the scope a conversation may pick from.

import { defineDoc, type ModelRef } from "@earendil-works/pi-durable";

/** The roles a session configures models for, root first. */
export const ROLES = ["root", "worker", "researcher"] as const;

export type Role = (typeof ROLES)[number];

/** One role's models: the scope it may pick from, and the default it starts on. */
export type RoleModel = {
  readonly scope: ModelRef[];
  readonly default: ModelRef;
};

/** Configured role models; an absent role has no model until `/model-defaults` sets one. */
export type RoleModels = {
  root?: RoleModel;
  worker?: RoleModel;
  researcher?: RoleModel;
};

/** What `/model` lists: one model of a configured provider. */
export type ModelInfo = {
  readonly provider: string;
  readonly id: string;
  readonly name: string;
  readonly contextWindow: number;
};

export const RoleModelsDoc = defineDoc<RoleModels>({
  kind: "key.model-roles",
  version: 1,
  scope: "session",
  initial: () => ({}),
  // Changed rarely and tiny: store each change as a base, never a long delta chain.
  checkpointWhen: () => true,
});

type ModelScope = { scope: ModelRef[] };

/** A conversation's model scope, rewound with it; a fork starts from the scope it was forked at. */
export const ModelScopeDoc = defineDoc<ModelScope>({
  kind: "key.model-scope",
  version: 1,
  scope: "conversation",
  history: "rewindable",
  fork: "asOf",
  initial: () => ({ scope: [] }),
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

/** Reject a scope that offers no model, or the same model twice. */
export function assertScope(scope: readonly ModelRef[]): void {
  if (scope.length === 0) throw new Error("model scope is empty");
  const seen = new Set<string>();
  for (const ref of scope) {
    const key = modelKey(ref);
    if (seen.has(key)) throw new Error(`model scope lists ${modelName(ref)} twice`);
    seen.add(key);
  }
}

/** Reject a model the scope does not offer. */
export function assertInScope(scope: readonly ModelRef[], ref: ModelRef): void {
  if (!scope.some((member) => modelKey(member) === modelKey(ref)))
    throw new Error(`${modelName(ref)} is not in the model scope`);
}

/** The role's configured models; a missing role points at the command that sets it. */
export function assertRoleModel(role: Role, models: RoleModels): RoleModel {
  const configured = models[role];
  if (configured === undefined)
    throw new Error(`no model for role ${role}: set one with /model-defaults`);
  assertScope(configured.scope);
  assertInScope(configured.scope, configured.default);
  return configured;
}

/** Step through the scope in scope order, wrapping; one model is its own neighbour. */
export function nextInScope(
  scope: readonly ModelRef[],
  current: ModelRef,
  direction: "forward" | "backward",
): ModelRef {
  assertScope(scope);
  assertInScope(scope, current);
  const step = direction === "forward" ? 1 : -1;
  const index = scope.findIndex((member) => modelKey(member) === modelKey(current));
  return scope[(index + step + scope.length) % scope.length];
}
