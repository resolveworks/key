// The scope picker as behaviour: role tabs hold their own draft, keys stage only the shortlist,
// save hands the host the exact order, and a default is never chosen or repaired here.

import type { ModelRef } from "@earendil-works/pi-durable";
import { stripTerminalSequences, type TUI } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";
import type { ModelInfo, Role, RoleModels } from "../src/models.ts";
import { ScopePicker } from "../src/scope-picker.ts";

/** All the picker asks of the TUI: render requests that go nowhere. */
const tui = { requestRender: () => undefined } as unknown as TUI;

const TAB = "\t";
const ENTER = "\r";
const ESCAPE = "\x1b";
const DOWN = "\x1b[B";
const ALT_DOWN = "\x1b[1;3B";
const CTRL_A = "\x01";
const CTRL_P = "\x10";
const CTRL_S = "\x13";
const CTRL_X = "\x18";

const drawn = (picker: { render(width: number): readonly string[] }): string =>
  stripTerminalSequences(picker.render(120).join("\n"));

const model = (provider: string, id: string, name = ""): ModelInfo => ({
  provider,
  id,
  name,
  contextWindow: 4096,
  thinkingLevel: "high",
});

const catalog = [
  model("deepseek", "pro", "Pro"),
  model("deepseek", "flash"),
  model("anthropic", "sonnet"),
];

const pro = { provider: "deepseek", modelId: "pro" };
const flash = { provider: "deepseek", modelId: "flash" };
const sonnet = { provider: "anthropic", modelId: "sonnet" };

const roleTarget = (
  id: Role,
  _label: string,
  scope: readonly ModelRef[],
  defaultRef?: ModelRef,
): { id: Role; scope: readonly ModelRef[]; default?: ModelRef } => ({
  id,
  scope,
  ...(defaultRef === undefined ? {} : { default: defaultRef }),
});

const open = (
  targets: readonly { id: Role; scope: readonly ModelRef[]; default?: ModelRef }[],
  available: readonly ModelInfo[] = catalog,
) => {
  const roles: RoleModels = {};
  for (const target of targets)
    roles[target.id] = {
      scope: target.scope.map((ref) => ({ ...ref })),
      ...(target.default === undefined ? {} : { default: target.default }),
    };
  const onSave = vi.fn();
  const onCancel = vi.fn();
  const picker = new ScopePicker(tui, available, roles, onSave, onCancel);
  return { picker, onSave, onCancel };
};

describe("ScopePicker", () => {
  test("opens on the given role with membership and default markings", () => {
    const { picker } = open([
      roleTarget("root", "Main", [pro, sonnet], sonnet),
      roleTarget("worker", "Worker", [flash], flash),
      roleTarget("researcher", "Researcher", [sonnet], sonnet),
    ]);
    const screen = drawn(picker);
    expect(screen).toContain("[main]");
    expect(screen).toContain("worker");
    expect(screen).toContain("researcher");
    expect(screen).toContain("[x] pro (Pro) [deepseek]");
    expect(screen).toContain("[x] sonnet [anthropic] (default)");
    expect(screen).toContain("[ ] flash [deepseek]");
    expect(screen).toContain("default anthropic/sonnet");
    expect(screen).toContain("2 scoped");
    expect(screen).toContain("ctrl+p provider");
    expect(screen).not.toContain("ctrl+d");
  });

  test("tab cycles the three roles and keeps each role's staged changes", () => {
    const { picker, onSave } = open([
      roleTarget("root", "Main", [pro, sonnet], sonnet),
      roleTarget("worker", "Worker", [flash], flash),
      roleTarget("researcher", "Researcher", [sonnet], sonnet),
    ]);
    picker.handleInput(ENTER);
    expect(drawn(picker)).toContain("[ ] pro (Pro) [deepseek]");
    picker.handleInput(TAB);
    expect(drawn(picker)).toContain("[worker]");
    picker.handleInput(TAB);
    expect(drawn(picker)).toContain("[researcher]");
    picker.handleInput(TAB);
    const screen = drawn(picker);
    expect(screen).toContain("[main]");
    expect(screen).toContain("[ ] pro (Pro) [deepseek]");
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", [sonnet]);
  });

  test("shift+tab cycles backward and preserves each role's staged scope", () => {
    const { picker, onSave } = open([
      roleTarget("root", "Main", [pro]),
      roleTarget("researcher", "Researcher", [sonnet]),
    ]);
    picker.handleInput(ENTER);
    for (const role of ["researcher", "worker", "main"]) {
      picker.handleInput("\x1b[Z");
      expect(drawn(picker)).toContain(`[${role}]`);
      picker.handleInput(CTRL_S);
    }
    expect(onSave.mock.calls).toEqual([
      ["researcher", [sonnet]],
      ["worker", []],
      ["root", []],
    ]);
  });

  test("save saves only the shortlist, with no default required", () => {
    const { picker, onSave } = open([roleTarget("root", "Main", [pro, flash])]);
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", [pro, flash]);
  });

  test("an empty shortlist saves as itself when the default lives outside it", () => {
    const { picker, onSave } = open([roleTarget("root", "Main", [], sonnet)]);
    const screen = drawn(picker);
    expect(screen).toContain("default anthropic/sonnet");
    expect(screen).toContain("0 scoped");
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", []);
  });

  test("search narrows the full catalog and enter stages membership", () => {
    const { picker, onSave } = open([roleTarget("root", "Main", [pro])]);
    for (const letter of "son") picker.handleInput(letter);
    const screen = drawn(picker);
    expect(screen).toContain("sonnet");
    expect(screen).not.toContain("flash");
    picker.handleInput(ENTER);
    expect(drawn(picker)).toContain("[x] sonnet [anthropic]");
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", [pro, sonnet]);
  });

  test("plain d is searchable, not a default shortcut", () => {
    const { picker } = open([roleTarget("root", "Main", [pro])]);
    picker.handleInput("d");
    const screen = drawn(picker);
    expect(screen).toContain("flash");
    expect(screen).not.toContain("sonnet");
  });

  test("enter toggles membership, appending a re-enabled model rather than reordering", () => {
    const { picker, onSave } = open([roleTarget("root", "Main", [pro, flash], pro)]);
    picker.handleInput(ENTER);
    picker.handleInput(ENTER);
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", [flash, pro]);
  });

  test("ctrl+p toggles every model of the highlighted provider", () => {
    const { picker, onSave } = open([roleTarget("root", "Main", [pro], pro)]);
    picker.handleInput(CTRL_P);
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", [pro, flash]);
    picker.handleInput(CTRL_P);
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", []);
  });

  test("ctrl+a enables all without reordering, ctrl+x clears the shortlist", () => {
    const { picker, onSave } = open([roleTarget("root", "Main", [sonnet], sonnet)]);
    picker.handleInput(CTRL_A);
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", [sonnet, pro, flash]);
    picker.handleInput(CTRL_X);
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", []);
  });

  test("alt+up/down reorders the highlighted enabled model and ignores disabled rows", () => {
    const { picker, onSave } = open([roleTarget("root", "Main", [pro, flash, sonnet], pro)]);
    picker.handleInput(ALT_DOWN);
    picker.handleInput(ALT_DOWN);
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", [flash, sonnet, pro]);

    const disabled = open([roleTarget("root", "Main", [pro], pro)]);
    disabled.picker.handleInput(DOWN);
    disabled.picker.handleInput(ALT_DOWN);
    disabled.picker.handleInput(CTRL_S);
    expect(disabled.onSave).toHaveBeenLastCalledWith("root", [pro]);
  });

  test("save hands over the exact ordered draft and stays open; escape cancels", () => {
    const { picker, onSave, onCancel } = open([roleTarget("root", "Main", [flash, pro], pro)]);
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", [flash, pro]);
    expect(onCancel).not.toHaveBeenCalled();
    picker.handleInput(ESCAPE);
    expect(onCancel).toHaveBeenCalled();
  });

  test("setSaved reflects a successful save and clears the unsaved mark", () => {
    const { picker } = open([roleTarget("root", "Main", [pro])]);
    picker.handleInput(ENTER);
    expect(drawn(picker)).toContain("unsaved");
    picker.setSaved("root", [flash]);
    const screen = drawn(picker);
    expect(screen).not.toContain("unsaved");
    expect(screen).toContain("[x] flash [deepseek]");
    expect(screen).not.toContain("[x] pro");
  });

  test("removing a default from the shortlist leaves it marked, for the host to keep", () => {
    const { picker, onSave } = open([roleTarget("root", "Main", [sonnet, pro], sonnet)]);
    picker.handleInput(ENTER);
    const screen = drawn(picker);
    expect(screen).toContain("[ ] sonnet [anthropic] (default)");
    expect(screen).toContain("default anthropic/sonnet");
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", [pro]);
  });

  test("escape cancels with no matching models and with an empty catalog", () => {
    const noMatch = open([roleTarget("root", "Main", [pro])]);
    for (const letter of "zzz") noMatch.picker.handleInput(letter);
    expect(drawn(noMatch.picker)).toContain("no matching models");
    noMatch.picker.handleInput(ESCAPE);
    expect(noMatch.onCancel).toHaveBeenCalledTimes(1);

    const empty = open([roleTarget("root", "Main", [])], []);
    expect(drawn(empty.picker)).toContain("no models available");
    empty.picker.handleInput(ESCAPE);
    expect(empty.onCancel).toHaveBeenCalledTimes(1);
  });

  test("an unavailable scoped ref is shown and can be removed", () => {
    const retired = { provider: "gone", modelId: "retired-model" };
    const { picker, onSave } = open([roleTarget("root", "Main", [pro, retired], pro)]);
    const screen = drawn(picker);
    expect(screen).toContain("[x] gone/retired-model (unavailable)");
    picker.handleInput(DOWN);
    picker.handleInput(ENTER);
    expect(drawn(picker)).not.toContain("retired-model");
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", [pro]);
  });
});
