// The pickers as behaviour: the model picker's scoped choice and role default, the thinking
// picker's target tabs, and escape leaving either.

import type { ModelRef } from "@earendil-works/pi-durable";
import { stripTerminalSequences, type TUI } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";
import type { Target } from "../src/defaults.ts";
import { ModelPicker } from "../src/model-picker.ts";
import type { ModelInfo, Role } from "../src/models.ts";
import { THINKING_LEVELS, type ThinkingDefaults } from "../src/thinking.ts";
import { ThinkingPicker } from "../src/thinking-picker.ts";

/** All either picker asks of the TUI: render requests that go nowhere. */
const tui = { requestRender: () => undefined } as unknown as TUI;

const TAB = "\t";
const ENTER = "\r";
const ESCAPE = "\x1b";
const DOWN = "\x1b[B";
const CTRL_S = "\x13";

/** What a picker draws, styles aside. */
const drawn = (picker: { render(width: number): readonly string[] }): string =>
  stripTerminalSequences(picker.render(100).join("\n"));

const model = (provider: string, id: string, name = ""): ModelInfo => ({
  provider,
  id,
  name,
  contextWindow: 4096,
});

/** One scope in the caller's order: the picker keeps it. */
const models = [
  model("deepseek", "flash"),
  model("anthropic", "sonnet"),
  model("deepseek", "pro", "Pro"),
];

const pro = { provider: "deepseek", modelId: "pro" };
const sonnet = { provider: "anthropic", modelId: "sonnet" };

describe("ModelPicker", () => {
  const open = ({
    current = pro,
    role = "root",
    default: saved,
    list = models,
  }: {
    readonly current?: ModelRef;
    readonly role?: Role;
    readonly default?: ModelRef;
    readonly list?: readonly ModelInfo[];
  } = {}) => {
    const onSelect = vi.fn();
    const onCancel = vi.fn();
    const picker = new ModelPicker(tui, {
      models: list,
      current,
      role,
      default: saved,
      onSelect,
      onCancel,
    });
    return { picker, onSelect, onCancel };
  };

  const rows = (picker: { render(width: number): readonly string[] }): string[] =>
    picker
      .render(100)
      .map((line) => stripTerminalSequences(line).trimStart())
      .filter((line) => /^(→ )?(deepseek|anthropic)\//.test(line));

  test("the rows keep the caller's scope order, current selected", () => {
    expect(rows(open().picker)).toEqual([
      "deepseek/flash",
      "anthropic/sonnet",
      "→ deepseek/pro (Pro)",
    ]);
  });

  test("the header names the role, current model, and saved role default, with key hints", () => {
    const screen = drawn(open({ default: sonnet }).picker);
    expect(screen).toContain("role main");
    expect(screen).toContain("current deepseek/pro");
    expect(screen).toContain("default anthropic/sonnet");
    expect(screen).toContain("enter switches");
    expect(screen).toContain("ctrl+s switches and saves default");
    expect(screen).toContain("esc closes");
    expect(drawn(open().picker)).toContain("default (unset)");
  });

  test("enter chooses the highlighted model without saving a default", () => {
    const { picker, onSelect } = open();
    picker.handleInput(ENTER);
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "pro" }), false);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  test("ctrl+s chooses the highlighted model and asks to save the role default", () => {
    const { picker, onSelect } = open();
    picker.handleInput(DOWN); // the row after the current one wraps to the scope's head
    picker.handleInput(CTRL_S);
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "flash" }), true);
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  test("escape cancels without choosing", () => {
    const { picker, onSelect, onCancel } = open();
    picker.handleInput(ESCAPE);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  test("typing narrows the list, and enter takes the highlighted match", () => {
    const { picker, onSelect } = open();
    for (const letter of "son") picker.handleInput(letter);
    const screen = drawn(picker);
    expect(screen).toContain("sonnet");
    expect(screen).not.toContain("flash");
    picker.handleInput(ENTER);
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "sonnet" }), false);
  });

  test("a query nothing matches says so", () => {
    const { picker, onSelect } = open();
    for (const letter of "zz") picker.handleInput(letter);
    const screen = drawn(picker);
    expect(screen).toContain("no matching models");
    expect(screen).not.toContain("sonnet");
    picker.handleInput(ENTER);
    expect(onSelect).not.toHaveBeenCalled();
  });

  test("a current model absent from the supplied scope is invalid", () => {
    const message = "current model deepseek/pro is not in the main model scope";
    expect(() => open({ list: [] })).toThrow(message);
    expect(() => open({ list: models.slice(0, 2) })).toThrow(message);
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
