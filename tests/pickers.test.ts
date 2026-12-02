// The pickers as behaviour: current models, role defaults, thinking levels, and escape.

import type { ModelRef } from "@earendil-works/pi-durable";
import { stripTerminalSequences, type TUI } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";
import type { Target } from "../src/defaults.ts";
import { ModelPicker } from "../src/model-picker.ts";
import type { ModelInfo, Role, RoleModels } from "../src/models.ts";
import { THINKING_LEVELS, type ThinkingDefaults } from "../src/thinking.ts";
import { ThinkingPicker } from "../src/thinking-picker.ts";

/** All the pickers ask of the TUI: render requests that go nowhere. */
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

/** One catalog in the caller's order: the pickers keep it. */
const models = [
  model("deepseek", "flash"),
  model("anthropic", "sonnet"),
  model("deepseek", "pro", "Pro"),
];

const sonnet = { provider: "anthropic", modelId: "sonnet" };
const pro = { provider: "deepseek", modelId: "pro" };

describe("ModelPicker", () => {
  const open = ({
    current,
    list = models,
    roles = {},
    role = "root",
  }: {
    readonly current?: ModelRef;
    readonly list?: readonly ModelInfo[];
    readonly roles?: RoleModels;
    readonly role?: Role;
  } = {}) => {
    const onSelect = vi.fn();
    const onSave = vi.fn();
    const onCancel = vi.fn();
    const picker = new ModelPicker(tui, {
      models: list,
      current,
      roles,
      role,
      onSelect,
      onSave,
      onCancel,
    });
    return { picker, onSelect, onSave, onCancel };
  };

  const rows = (picker: { render(width: number): readonly string[] }): string[] =>
    picker
      .render(100)
      .map((line) => stripTerminalSequences(line).trimStart())
      .filter((line) => /^(→ )?(deepseek|anthropic)\//.test(line));

  test("the rows are the whole catalog in order, current selected", () => {
    expect(rows(open({ current: pro }).picker)).toEqual([
      "deepseek/flash",
      "anthropic/sonnet",
      "→ deepseek/pro (Pro)",
    ]);
  });

  test("the header names the current model, or says there is none", () => {
    const screen = drawn(open({ current: pro }).picker);
    expect(screen).toContain("current deepseek/pro");
    expect(screen).toContain("enter chooses");
    expect(screen).toContain("esc closes");
    expect(screen).toContain("ctrl+s saves default");
    expect(drawn(open().picker)).toContain("current (unset)");
  });

  test("enter chooses the highlighted model; ctrl+s only saves the role default", () => {
    const { picker, onSelect, onSave } = open({ current: pro });
    picker.handleInput(ENTER);
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "pro" }));
    expect(onSave).not.toHaveBeenCalled();
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenCalledWith("root", expect.objectContaining({ id: "pro" }));
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  test("a current model outside the catalog opens on the first row without failing", () => {
    const { picker, onSelect } = open({ current: sonnet, list: [models[0], models[2]] });
    expect(drawn(picker)).toContain("current anthropic/sonnet");
    picker.handleInput(ENTER);
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "flash" }));
  });

  test("escape cancels without choosing", () => {
    const { picker, onSelect, onCancel } = open({ current: pro });
    picker.handleInput(ESCAPE);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  test("typing narrows the list, and enter takes the highlighted match", () => {
    const { picker, onSelect } = open({ current: pro });
    for (const letter of "son") picker.handleInput(letter);
    const screen = drawn(picker);
    expect(screen).toContain("sonnet");
    expect(screen).not.toContain("flash");
    picker.handleInput(ENTER);
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "sonnet" }));
  });

  test("a query nothing matches says so", () => {
    const { picker, onSelect } = open({ current: pro });
    for (const letter of "zz") picker.handleInput(letter);
    const screen = drawn(picker);
    expect(screen).toContain("no matching models");
    expect(screen).not.toContain("sonnet");
    picker.handleInput(ENTER);
    expect(onSelect).not.toHaveBeenCalled();
  });

  test("the tabs are all three roles, with the active role's default", () => {
    const screen = drawn(open().picker);
    expect(screen).toContain("[main]");
    expect(screen).toContain("worker");
    expect(screen).toContain("researcher");
    expect(screen).toContain("default (unset)");
    expect(screen).toContain("ctrl+s saves default");
  });

  test("ctrl+s saves just the highlighted model for the active role", () => {
    const { picker, onSave } = open();
    picker.handleInput(DOWN);
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenCalledWith("root", expect.objectContaining({ id: "sonnet" }));
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  test("tab walks every role and keeps each role's saved default in view", () => {
    const { picker, onSave } = open({ roles: { root: { scope: [], default: sonnet } } });
    expect(drawn(picker)).toContain("(default)");
    picker.handleInput(TAB);
    expect(drawn(picker)).toContain("[worker]");
    expect(drawn(picker)).toContain("default (unset)");
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("worker", expect.objectContaining({ id: "flash" }));
    picker.handleInput(TAB);
    expect(drawn(picker)).toContain("[researcher]");
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("researcher", expect.objectContaining({ id: "flash" }));
  });

  test("an accepted default lands in the header and stays the selection", () => {
    const { picker, onSave } = open({ current: pro });
    picker.setDefault("root", pro);
    const screen = drawn(picker);
    expect(screen).toContain("default deepseek/pro");
    expect(screen).toContain("→ deepseek/pro (Pro) (default)");
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenCalledWith("root", expect.objectContaining({ id: "pro" }));
  });

  test("opens on the context's role and keeps Enter independent of the default tab", () => {
    const { picker, onSelect, onSave } = open({ current: pro, role: "worker" });
    expect(drawn(picker)).toContain("[worker]");
    picker.handleInput(TAB);
    expect(drawn(picker)).toContain("[researcher]");
    picker.handleInput(ENTER);
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "flash" }));
    expect(onSave).not.toHaveBeenCalled();
  });

  test("an empty search result cannot save a default", () => {
    const { picker, onSave } = open();
    picker.handleInput("zz");
    picker.handleInput(CTRL_S);
    expect(onSave).not.toHaveBeenCalled();
  });

  test("escape cancels without saving", () => {
    const { picker, onSave, onCancel } = open();
    picker.handleInput(ESCAPE);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onSave).not.toHaveBeenCalled();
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
