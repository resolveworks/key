// The model domain as other modules use it: configuration invariants and stepping through a scope.

import { describe, expect, test } from "vitest";
import { assertInScope, assertRoleModel, assertScope, nextInScope } from "../src/models.ts";

const opus = { provider: "anthropic", modelId: "opus" };
const sonnet = { provider: "anthropic", modelId: "sonnet" };
const flash = { provider: "deepseek", modelId: "flash" };
const scope = [opus, sonnet, flash];

describe("role models", () => {
  test("a role without models names itself and the command that sets them", () => {
    expect(() => assertRoleModel("researcher", {})).toThrow(
      "no model for role researcher: set one with /model-defaults",
    );
  });

  test("a configured role returns its models when its default belongs to its scope", () => {
    const models = { worker: { scope: [opus, sonnet], default: sonnet } };
    expect(assertRoleModel("worker", models)).toBe(models.worker);
  });

  test("a role whose scope is empty or whose default is outside it is invalid", () => {
    expect(() => assertRoleModel("worker", { worker: { scope: [], default: sonnet } })).toThrow(
      "model scope is empty",
    );
    expect(() => assertRoleModel("worker", { worker: { scope: [opus], default: sonnet } })).toThrow(
      "anthropic/sonnet is not in the model scope",
    );
  });
});

describe("scopes", () => {
  test("must offer at least one model, once", () => {
    expect(() => assertScope(scope)).not.toThrow();
    expect(() => assertScope([])).toThrow("model scope is empty");
    expect(() => assertScope([opus, { ...opus }])).toThrow(
      "model scope lists anthropic/opus twice",
    );
  });

  test("reject a model they do not offer", () => {
    expect(() => assertInScope(scope, sonnet)).not.toThrow();
    expect(() => assertInScope(scope, { provider: "anthropic", modelId: "haiku" })).toThrow(
      "anthropic/haiku is not in the model scope",
    );
  });

  test("step forward and backward in scope order, wrapping at both ends", () => {
    expect(nextInScope(scope, sonnet, "forward")).toBe(flash);
    expect(nextInScope(scope, flash, "forward")).toBe(opus);
    expect(nextInScope(scope, opus, "backward")).toBe(flash);
  });

  test("a one-model scope is its own neighbour", () => {
    expect(nextInScope([opus], opus, "forward")).toBe(opus);
    expect(nextInScope([opus], opus, "backward")).toBe(opus);
  });

  test("step rejects an invalid scope or a current model outside it", () => {
    expect(() => nextInScope([], opus, "forward")).toThrow("model scope is empty");
    expect(() => nextInScope([opus, opus], opus, "forward")).toThrow(
      "model scope lists anthropic/opus twice",
    );
    expect(() => nextInScope(scope, { provider: "x", modelId: "y" }, "forward")).toThrow(
      "x/y is not in the model scope",
    );
  });
});
