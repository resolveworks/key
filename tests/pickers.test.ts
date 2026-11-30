// The two pickers as behaviour: the header naming both defaults, the hint following a tab, enter
// handing the current target its item, escape leaving, and a saved default landing in place.

import { stripTerminalSequences, type TUI } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";
import type { Target } from "../src/defaults.ts";
import { ModelPicker } from "../src/model-picker.ts";
import type { ModelDefaults, ModelInfo } from "../src/models.ts";
import { THINKING_LEVELS, type ThinkingDefaults } from "../src/thinking.ts";
import { ThinkingPicker } from "../src/thinking-picker.ts";

/** All either picker asks of the TUI: render requests that go nowhere. */
const tui = { requestRender: () => undefined } as unknown as TUI;

const TAB = "\t";
const ENTER = "\r";
const ESCAPE = "\x1b";
const DOWN = "\x1b[B";

/** What a picker draws, styles aside. */
const drawn = (picker: { render(width: number): readonly string[] }): string =>
  stripTerminalSequences(picker.render(100).join("\n"));

const model = (provider: string, id: string, name = ""): ModelInfo => ({
  provider,
  id,
  name,
  contextWindow: 4096,
});

/** Two providers' models, in no order of their own: the list sorts them. */
const models = [
  model("deepseek", "flash"),
  model("anthropic", "sonnet"),
  model("deepseek", "pro", "Pro"),
];

const pro = { provider: "deepseek", modelId: "pro" };

describe("ModelPicker", () => {
  const open = (
    defaults: ModelDefaults = {},
    target: Target = "conversation",
    list: readonly ModelInfo[] = models,
  ) => {
    const onSelect = vi.fn();
    const onCancel = vi.fn();
    const picker = new ModelPicker(tui, list, defaults, target, onSelect, onCancel);
    return { picker, onSelect, onCancel };
  };

  test("the header names both defaults, the hint the target being set", () => {
    const screen = drawn(open({ conversation: pro }).picker);
    expect(screen).toContain("conversations deepseek/pro");
    expect(screen).toContain("children (unset)");
    expect(screen).toContain("→ conversations");
    expect(screen).toContain("configured providers only");
  });

  test("tab moves the target the hint names, and the header's two lines stay put", () => {
    const { picker } = open({ conversation: pro });
    picker.handleInput(TAB);
    const screen = drawn(picker);
    expect(screen).toContain("→ children");
    expect(screen).toContain("conversations deepseek/pro");
    expect(screen).toContain("children (unset)");
  });

  test("enter hands the current target its selection; escape leaves without one", () => {
    const { picker, onSelect, onCancel } = open({ conversation: pro });
    picker.handleInput(ENTER);
    expect(onSelect).toHaveBeenCalledWith("conversation", expect.objectContaining({ id: "pro" }));
    // Off a target with no default the list opens at its head: the first provider's model.
    picker.handleInput(TAB);
    picker.handleInput(ENTER);
    expect(onSelect).toHaveBeenLastCalledWith("child", expect.objectContaining({ id: "sonnet" }));
    picker.handleInput(ESCAPE);
    expect(onCancel).toHaveBeenCalled();
    expect(onSelect).toHaveBeenCalledTimes(2);
  });

  test("a saved model lands in the header and stays the selection, the picker open", () => {
    const { picker, onSelect } = open();
    picker.setDefault("child", models[2]);
    const screen = drawn(picker);
    expect(screen).toContain("children deepseek/pro");
    expect(screen).toContain("→ children");
    picker.handleInput(ENTER);
    expect(onSelect).toHaveBeenCalledWith("child", expect.objectContaining({ id: "pro" }));
  });

  test("typing narrows the list to the models it names", () => {
    const { picker, onSelect } = open();
    for (const letter of "son") picker.handleInput(letter);
    const screen = drawn(picker);
    expect(screen).toContain("sonnet");
    expect(screen).not.toContain("flash");
    picker.handleInput(ENTER);
    expect(onSelect).toHaveBeenCalledWith(
      "conversation",
      expect.objectContaining({ id: "sonnet" }),
    );
  });

  test("a query nothing matches says so, as does no configured provider at all", () => {
    const { picker } = open();
    for (const letter of "zz") picker.handleInput(letter);
    const screen = drawn(picker);
    expect(screen).toContain("no matching models");
    expect(screen).not.toContain("sonnet");
    expect(drawn(open({}, "conversation", []).picker)).toContain(
      "no models from configured providers",
    );
  });
});

describe("ThinkingPicker", () => {
  const open = (defaults: ThinkingDefaults = {}, target: Target = "conversation") => {
    const onSelect = vi.fn();
    const onCancel = vi.fn();
    const picker = new ThinkingPicker(tui, defaults, target, onSelect, onCancel);
    return { picker, onSelect, onCancel };
  };

  test("the header names both defaults, an unset one running at pi's own level", () => {
    const screen = drawn(open({ conversation: "low" }).picker);
    expect(screen).toContain("conversations low");
    expect(screen).toContain("children high");
    expect(screen).toContain("→ conversations");
  });

  test("every level pi-ai knows is a row", () => {
    const screen = drawn(open().picker);
    for (const level of THINKING_LEVELS) expect(screen).toContain(level);
  });

  test("tab moves the target the hint names", () => {
    const { picker } = open({ conversation: "low" });
    picker.handleInput(TAB);
    expect(drawn(picker)).toContain("→ children");
  });

  test("enter hands the current target the level it is on; escape leaves without one", () => {
    const { picker, onSelect, onCancel } = open({ conversation: "low" });
    picker.handleInput(DOWN); // the level below the target's default
    picker.handleInput(ENTER);
    expect(onSelect).toHaveBeenCalledWith("conversation", "medium");
    // Off a target with no default it runs at pi's own.
    picker.handleInput(TAB);
    picker.handleInput(ENTER);
    expect(onSelect).toHaveBeenLastCalledWith("child", "high");
    picker.handleInput(ESCAPE);
    expect(onCancel).toHaveBeenCalled();
    expect(onSelect).toHaveBeenCalledTimes(2);
  });

  test("a saved level lands in the header and stays the selection", () => {
    const { picker, onSelect } = open();
    picker.setDefault("child", "max");
    const screen = drawn(picker);
    expect(screen).toContain("children max");
    expect(screen).toContain("conversations high");
    expect(screen).toContain("→ children");
    picker.handleInput(ENTER);
    expect(onSelect).toHaveBeenCalledWith("child", "max");
  });
});
