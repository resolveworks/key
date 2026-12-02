// The model domain as other modules use it: defaults, shortlists, and stepping through them.

import { describe, expect, test } from "vitest";
import {
  assertScope,
  MODEL_TARGETS,
  modelDefault,
  modelTarget,
  modelTargetLabel,
  nextInScope,
  ROLES,
  roleLabel,
} from "../src/models.ts";

const opus = { provider: "anthropic", modelId: "opus" };
const sonnet = { provider: "anthropic", modelId: "sonnet" };
const flash = { provider: "deepseek", modelId: "flash" };
const scope = [opus, sonnet, flash];

test("models share a subagent target without changing the actual roles", () => {
  expect(ROLES.map(roleLabel)).toEqual(["main", "worker", "researcher"]);
  expect(ROLES.map(modelTarget)).toEqual(["root", "subagent", "subagent"]);
  expect(MODEL_TARGETS.map(modelTargetLabel)).toEqual(["main", "subagent"]);
});

describe("model defaults", () => {
  test("a target without a default names itself and the command that sets one", () => {
    expect(() => modelDefault("subagent", { subagent: { scope: [opus] } })).toThrow(
      "no model for subagent: set one with /model",
    );
  });

  test("a target with a default returns it, whether or not its scope lists it", () => {
    expect(modelDefault("root", { root: { scope: [], default: sonnet } })).toEqual(sonnet);
    expect(modelDefault("root", { root: { scope: [opus], default: sonnet } })).toEqual(sonnet);
  });
});

describe("scopes", () => {
  test("may be empty, but never list the same model twice", () => {
    expect(() => assertScope([])).not.toThrow();
    expect(() => assertScope(scope)).not.toThrow();
    expect(() => assertScope([opus, { ...opus }])).toThrow(
      "model scope lists anthropic/opus twice",
    );
  });
});

describe("stepping through a scope", () => {
  test("move forward and backward in scope order, wrapping at both ends", () => {
    expect(nextInScope(scope, sonnet, "forward")).toBe(flash);
    expect(nextInScope(scope, flash, "forward")).toBe(opus);
    expect(nextInScope(scope, opus, "backward")).toBe(flash);
  });

  test("a one-model scope is its own neighbour", () => {
    expect(nextInScope([opus], opus, "forward")).toBe(opus);
    expect(nextInScope([opus], opus, "backward")).toBe(opus);
  });

  test("an absent current model enters at the first going forward or the last going backward", () => {
    expect(nextInScope(scope, undefined, "forward")).toBe(opus);
    expect(nextInScope(scope, undefined, "backward")).toBe(flash);
  });

  test("a current model outside the scope enters at the first going forward or the last going backward", () => {
    const outside = { provider: "other", modelId: "model" };
    expect(nextInScope(scope, outside, "forward")).toBe(opus);
    expect(nextInScope(scope, outside, "backward")).toBe(flash);
  });

  test("an empty scope fails clearly and a duplicate scope is invalid", () => {
    expect(() => nextInScope([], opus, "forward")).toThrow("model scope is empty");
    expect(() => nextInScope([opus, opus], opus, "forward")).toThrow(
      "model scope lists anthropic/opus twice",
    );
  });
});
