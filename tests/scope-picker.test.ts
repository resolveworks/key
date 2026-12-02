// The scope picker as behaviour: target tabs hold their own draft, keys stage only, save hands
// the host the exact order, and nothing chooses a default or repairs a scope on its own.

import type { ModelRef } from "@earendil-works/pi-durable";
import { stripTerminalSequences, type TUI } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";
import type { ModelInfo } from "../src/models.ts";
import { ScopePicker, type ScopeTarget, type ScopeTargetId } from "../src/scope-picker.ts";

/** All the picker asks of the TUI: render requests that go nowhere. */
const tui = { requestRender: () => undefined } as unknown as TUI;

const TAB = "\t";
const ENTER = "\r";
const ESCAPE = "\x1b";
const DOWN = "\x1b[B";
const ALT_DOWN = "\x1b[1;3B";
const CTRL_A = "\x01";
const CTRL_D = "\x04";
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
  id: Exclude<ScopeTargetId, "current">,
  label: string,
  scope: readonly ModelRef[],
  defaultRef?: ModelRef,
): ScopeTarget => ({
  id,
  label,
  scope,
  ...(defaultRef === undefined ? {} : { default: defaultRef }),
});

const currentTarget = (scope: readonly ModelRef[], current: ModelRef): ScopeTarget => ({
  id: "current",
  label: "Current",
  scope,
  current,
});

const open = (
  targets: readonly ScopeTarget[],
  initial: ScopeTargetId,
  available: readonly ModelInfo[] = catalog,
) => {
  const onSave = vi.fn();
  const onCancel = vi.fn();
  const picker = new ScopePicker(tui, available, targets, initial, onSave, onCancel);
  return { picker, onSave, onCancel };
};

describe("ScopePicker", () => {
  test("opens on the given target with membership and default markings", () => {
    const { picker } = open(
      [
        currentTarget([sonnet], sonnet),
        roleTarget("root", "Main", [pro, sonnet], sonnet),
        roleTarget("worker", "Worker", [flash], flash),
        roleTarget("researcher", "Researcher", [sonnet], sonnet),
      ],
      "root",
    );
    const screen = drawn(picker);
    expect(screen).toContain("[Main]");
    expect(screen).toContain("[x] pro (Pro) [deepseek]");
    expect(screen).toContain("[x] sonnet [anthropic] (default)");
    expect(screen).toContain("[ ] flash [deepseek]");
    expect(screen).toContain("default anthropic/sonnet");
    expect(screen).toContain("2 scoped");
    expect(screen).toContain("ctrl+d default");
  });

  test("the current target marks the running model and has no default shortcut", () => {
    const { picker } = open([currentTarget([sonnet], sonnet)], "current");
    const screen = drawn(picker);
    expect(screen).toContain("[Current]");
    expect(screen).toContain("[x] sonnet [anthropic] (current)");
    expect(screen).toContain("current anthropic/sonnet");
    expect(screen).not.toContain("ctrl+d default");
  });

  test("tab cycles targets and keeps each target's staged changes", () => {
    const { picker, onSave } = open(
      [
        currentTarget([pro], pro),
        roleTarget("root", "Main", [pro, sonnet], sonnet),
        roleTarget("worker", "Worker", [flash], flash),
        roleTarget("researcher", "Researcher", [sonnet], sonnet),
      ],
      "root",
    );
    picker.handleInput(ENTER);
    expect(drawn(picker)).toContain("[ ] pro (Pro) [deepseek]");
    picker.handleInput(TAB);
    expect(drawn(picker)).toContain("[Worker]");
    picker.handleInput(TAB);
    expect(drawn(picker)).toContain("[Researcher]");
    picker.handleInput(TAB);
    expect(drawn(picker)).toContain("[Current]");
    picker.handleInput(TAB);
    const screen = drawn(picker);
    expect(screen).toContain("[Main]");
    expect(screen).toContain("[ ] pro (Pro) [deepseek]");
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", { scope: [sonnet], default: sonnet });
  });

  test("ctrl+d bootstraps an explicit default and appends it to the scope", () => {
    const { picker, onSave } = open([roleTarget("root", "Main", [pro])], "root");
    picker.handleInput(DOWN);
    picker.handleInput(CTRL_D);
    const screen = drawn(picker);
    expect(screen).toContain("[x] flash [deepseek] (default)");
    expect(screen).toContain("default deepseek/flash");
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", {
      scope: [pro, flash],
      default: flash,
    });
  });

  test("ctrl+d does nothing on the current target", () => {
    const { picker, onSave } = open([currentTarget([sonnet], sonnet)], "current");
    picker.handleInput(DOWN);
    picker.handleInput(CTRL_D);
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("current", { scope: [sonnet] });
  });

  test("save omits a default nothing chose, rather than picking the first model", () => {
    const { picker, onSave } = open([roleTarget("root", "Main", [pro, flash])], "root");
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", { scope: [pro, flash] });
  });

  test("search narrows the full catalog and enter stages membership", () => {
    const { picker, onSave } = open([roleTarget("root", "Main", [pro])], "root");
    for (const letter of "son") picker.handleInput(letter);
    const screen = drawn(picker);
    expect(screen).toContain("sonnet");
    expect(screen).not.toContain("flash");
    picker.handleInput(ENTER);
    expect(drawn(picker)).toContain("[x] sonnet [anthropic]");
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", { scope: [pro, sonnet] });
  });

  test("plain d is searchable, not the default shortcut", () => {
    const { picker } = open([roleTarget("root", "Main", [pro])], "root");
    picker.handleInput("d");
    const screen = drawn(picker);
    expect(screen).toContain("flash");
    expect(screen).not.toContain("sonnet");
  });

  test("enter toggles membership, appending a re-enabled model rather than reordering", () => {
    const { picker, onSave } = open([roleTarget("root", "Main", [pro, flash], pro)], "root");
    picker.handleInput(ENTER);
    picker.handleInput(ENTER);
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", { scope: [flash, pro], default: pro });
  });

  test("ctrl+p toggles every model of the highlighted provider", () => {
    const { picker, onSave } = open([roleTarget("root", "Main", [pro], pro)], "root");
    picker.handleInput(CTRL_P);
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", {
      scope: [pro, flash],
      default: pro,
    });
    picker.handleInput(CTRL_P);
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", { scope: [], default: pro });
  });

  test("ctrl+a enables all without reordering, ctrl+x clears without touching the default", () => {
    const { picker, onSave } = open([roleTarget("root", "Main", [sonnet], sonnet)], "root");
    picker.handleInput(CTRL_A);
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", {
      scope: [sonnet, pro, flash],
      default: sonnet,
    });
    picker.handleInput(CTRL_X);
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", { scope: [], default: sonnet });
  });

  test("alt+up/down reorders the highlighted enabled model and ignores disabled rows", () => {
    const { picker, onSave } = open(
      [roleTarget("root", "Main", [pro, flash, sonnet], pro)],
      "root",
    );
    picker.handleInput(ALT_DOWN);
    picker.handleInput(ALT_DOWN);
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", {
      scope: [flash, sonnet, pro],
      default: pro,
    });

    const disabled = open([roleTarget("root", "Main", [pro], pro)], "root");
    disabled.picker.handleInput(DOWN);
    disabled.picker.handleInput(ALT_DOWN);
    disabled.picker.handleInput(CTRL_S);
    expect(disabled.onSave).toHaveBeenLastCalledWith("root", { scope: [pro], default: pro });
  });

  test("save hands over the exact ordered draft and stays open; escape cancels", () => {
    const { picker, onSave, onCancel } = open(
      [roleTarget("root", "Main", [flash, pro], pro)],
      "root",
    );
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", {
      scope: [flash, pro],
      default: pro,
    });
    expect(onCancel).not.toHaveBeenCalled();
    picker.handleInput(ESCAPE);
    expect(onCancel).toHaveBeenCalled();
  });

  test("setSaved reflects a successful save and clears the unsaved mark", () => {
    const { picker } = open([roleTarget("root", "Main", [pro], pro)], "root");
    picker.handleInput(ENTER);
    expect(drawn(picker)).toContain("unsaved");
    picker.setSaved("root", { scope: [flash], default: flash });
    const screen = drawn(picker);
    expect(screen).not.toContain("unsaved");
    expect(screen).toContain("[x] flash [deepseek] (default)");
    expect(screen).toContain("default deepseek/flash");
    expect(screen).not.toContain("[x] pro");
  });

  test("removing a default leaves it unset in the scope, for the host to reject", () => {
    const { picker, onSave } = open([roleTarget("root", "Main", [sonnet, pro], sonnet)], "root");
    picker.handleInput(ENTER);
    const screen = drawn(picker);
    expect(screen).toContain("[ ] sonnet [anthropic] (default)");
    expect(screen).toContain("default anthropic/sonnet");
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", { scope: [pro], default: sonnet });
  });

  test("removing the current model leaves it marked, for the host to reject", () => {
    const { picker, onSave } = open([currentTarget([sonnet], sonnet)], "current");
    picker.handleInput(ENTER);
    const screen = drawn(picker);
    expect(screen).toContain("[ ] sonnet [anthropic] (current)");
    expect(screen).toContain("current anthropic/sonnet");
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("current", { scope: [] });
  });

  test("escape cancels with no matching models and with an empty catalog", () => {
    const noMatch = open([roleTarget("root", "Main", [pro])], "root");
    for (const letter of "zzz") noMatch.picker.handleInput(letter);
    expect(drawn(noMatch.picker)).toContain("no matching models");
    noMatch.picker.handleInput(ESCAPE);
    expect(noMatch.onCancel).toHaveBeenCalledTimes(1);

    const empty = open([roleTarget("root", "Main", [])], "root", []);
    expect(drawn(empty.picker)).toContain("no models available");
    empty.picker.handleInput(ESCAPE);
    expect(empty.onCancel).toHaveBeenCalledTimes(1);
  });

  test("an unavailable scoped ref is shown and can be removed", () => {
    const retired = { provider: "gone", modelId: "retired-model" };
    const { picker, onSave } = open([roleTarget("root", "Main", [pro, retired], pro)], "root");
    const screen = drawn(picker);
    expect(screen).toContain("[x] gone/retired-model (unavailable)");
    picker.handleInput(DOWN);
    picker.handleInput(ENTER);
    expect(drawn(picker)).not.toContain("retired-model");
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", { scope: [pro], default: pro });
  });
});
