// The model domain: defaults and shortlists for main and its subagents.

import {
  clampThinkingLevel,
  getSupportedThinkingLevels,
  type Models,
  type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import { defineDoc, type ModelRef, type Tx } from "@earendil-works/pi-durable";
import { DEFAULT_THINKING_LEVEL, ThinkingDefaultsDoc } from "./thinking.ts";

/** Conversation roles, root first. */
export const ROLES = ["root", "worker", "researcher"] as const;

export type Role = (typeof ROLES)[number];

/** Model settings are shared by both subagent roles. */
export const MODEL_TARGETS = ["root", "subagent"] as const;

export type ModelTarget = (typeof MODEL_TARGETS)[number];

/** The shortlist to cycle through and the model a new conversation starts on. The default need
 * not belong to the shortlist. */
export type ModelSelection = {
  readonly scope: ModelRef[];
  readonly default?: ModelRef;
};

export type ModelSelections = Partial<Record<ModelTarget, ModelSelection>>;

/** An edit to the shortlist the user saw, not a replacement for saved preferences. */
export type ScopeEdit = {
  readonly add: readonly ModelRef[];
  readonly remove: readonly ModelRef[];
  readonly order: readonly ModelRef[];
};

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
  readonly thinkingLevels: readonly ModelThinkingLevel[];
};

/** Saved preferences survive changes to the available catalog. */
export const ModelPreferencesDoc = defineDoc<ModelSelections>({
  kind: "key.model-selections",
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

export function modelTarget(role: Role): ModelTarget {
  return role === "root" ? "root" : "subagent";
}

export function modelTargetLabel(target: ModelTarget): string {
  return target === "root" ? "main" : target;
}

/** One model's identity within a scope, NUL-separated so no provider or ID can alias another. */
export function modelKey(ref: ModelRef): string {
  return `${ref.provider}\u0000${ref.modelId}`;
}

/** Canonical `provider/model-id`, as the API and transcripts name a model. */
export function modelName(ref: ModelRef): string {
  return `${ref.provider}/${ref.modelId}`;
}

export function resolveModel(models: Models, ref: ModelRef) {
  const model = models.getModel(ref.provider, ref.modelId);
  if (model === undefined) throw new Error(`unknown model: ${modelName(ref)}`);
  return model;
}

export function requireAvailable(
  models: Models,
  catalog: ReadonlySet<string>,
  ref: ModelRef,
): void {
  if (catalog.has(modelKey(ref))) return;
  resolveModel(models, ref);
  throw new Error(`model ${modelName(ref)} is not available`);
}

export function requireThinkingLevel(
  models: Models,
  model: ModelRef,
  level: ModelThinkingLevel,
): void {
  if (!getSupportedThinkingLevels(resolveModel(models, model)).includes(level))
    throw new Error(`${modelName(model)} does not support thinking level ${level}`);
}

/** A requested level must be supported. Only role defaults are clamped. */
export async function modelConfiguration(
  tx: Tx,
  models: Models,
  model: ModelRef,
  role: Role,
  thinkingLevel?: ModelThinkingLevel,
): Promise<ModelConfiguration> {
  if (thinkingLevel !== undefined) {
    requireThinkingLevel(models, model, thinkingLevel);
    return { model: { ...model }, thinkingLevel };
  }
  const level = (await tx.doc(ThinkingDefaultsDoc))[role] ?? DEFAULT_THINKING_LEVEL;
  return {
    model: { ...model },
    thinkingLevel: clampThinkingLevel(resolveModel(models, model), level),
  };
}

export function modelRef({ provider, id }: Pick<ModelInfo, "provider" | "id">): ModelRef {
  return { provider, modelId: id };
}

export function availableModelKeys(
  models: readonly Pick<ModelInfo, "provider" | "id">[],
): ReadonlySet<string> {
  return new Set(models.map((model) => modelKey(modelRef(model))));
}

export function effectiveSelection(
  selection: ModelSelection | undefined,
  available: ReadonlySet<string>,
): ModelSelection {
  const includes = (ref: ModelRef) => available.has(modelKey(ref));
  const preferred = selection?.default;
  return {
    scope: selection?.scope.filter(includes) ?? [],
    ...(preferred !== undefined && includes(preferred) ? { default: preferred } : {}),
  };
}

export function effectiveSelections(
  preferences: ModelSelections,
  available: ReadonlySet<string>,
): ModelSelections {
  const selections: ModelSelections = {};
  for (const target of MODEL_TARGETS) {
    if (preferences[target] !== undefined)
      selections[target] = effectiveSelection(preferences[target], available);
  }
  return selections;
}

export function scopeEdit(before: readonly ModelRef[], after: readonly ModelRef[]): ScopeEdit {
  const difference = (left: readonly ModelRef[], right: readonly ModelRef[]) => {
    const keys = new Set(right.map(modelKey));
    return left.filter((ref) => !keys.has(modelKey(ref)));
  };
  return { add: difference(after, before), remove: difference(before, after), order: after };
}

/** Reorder only the named members; unseen preferences keep their slots among retained models. */
export function applyScopeEdit(scope: readonly ModelRef[], edit: ScopeEdit): ModelRef[] {
  assertScope(edit.order);
  const members = new Map([...scope, ...edit.add].map((ref) => [modelKey(ref), ref]));
  for (const ref of edit.remove) members.delete(modelKey(ref));
  const ordered = edit.order.filter((ref) => members.has(modelKey(ref)));
  const slots = new Set(ordered.map(modelKey));
  let next = 0;
  return [...members].map(([key, ref]) => (slots.has(key) ? ordered[next++] : ref));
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

/** A target's effective default, or the command that sets one. */
export function modelDefault(target: ModelTarget, selection: ModelSelection): ModelRef {
  const ref = selection.default;
  if (ref === undefined) throw new Error(`no model for ${target}: set one with /model`);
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
