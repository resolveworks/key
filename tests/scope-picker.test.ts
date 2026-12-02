// The scope picker as behaviour: model tabs hold their own draft, keys stage only the shortlist,
// save hands the host the exact order, and a default is never chosen or repaired here.

import type { ModelRef } from "@earendil-works/pi-durable";
import { stripTerminalSequences, type TUI } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";
import type { ModelInfo, ModelSelection, ModelSelections } from "../src/models.ts";
import { ScopePicker } from "../src/scope-picker.ts";

/** All the picker asks of the TUI: render requests that go nowhere. */
const tui = { requestRender: () => undefined } as unknown as TUI;

const TAB = "\t";
const SHIFT_TAB = "\x1b[Z";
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

const selection = (scope: ModelRef[], defaultRef?: ModelRef): ModelSelection => ({
  scope,
  default: defaultRef,
});

const open = (selections: ModelSelections, available: readonly ModelInfo[] = catalog) => {
  const onSave = vi.fn();
  const onCancel = vi.fn();
  const picker = new ScopePicker(tui, available, selections, onSave, onCancel);
  return { picker, onSave, onCancel };
};

describe("ScopePicker", () => {
  test("opens on Main with membership and default markings and one Subagent tab", () => {
    const { picker } = open({ root: selection([pro, sonnet], sonnet) });
    const screen = drawn(picker);
    expect(screen).toContain("model  [main]  subagent  ·  default anthropic/sonnet");
    expect(screen).toContain("[x] pro (Pro) [deepseek]");
    expect(screen).toContain("[x] sonnet [anthropic] (default)");
    expect(screen).toContain("[ ] flash [deepseek]");
    expect(screen).toContain("2 scoped");
    expect(screen).toContain("ctrl+p provider");
    expect(screen).not.toContain("ctrl+d");
  });

  test("tab wraps and preserves both staged shortlists", () => {
    const { picker, onSave } = open({
      root: selection([pro, sonnet], sonnet),
      subagent: selection([flash], flash),
    });
    picker.handleInput(ENTER);
    expect(drawn(picker)).toContain("[ ] pro (Pro) [deepseek]");
    picker.handleInput(TAB);
    expect(drawn(picker)).toContain("main  [subagent]  ·  default deepseek/flash");
    picker.handleInput(CTRL_X);
    picker.handleInput(TAB);
    expect(drawn(picker)).toContain("[main]");
    expect(drawn(picker)).toContain("[ ] pro (Pro) [deepseek]");
    picker.handleInput(CTRL_S);
    picker.handleInput(TAB);
    expect(drawn(picker)).toContain("0 scoped · unsaved");
    picker.handleInput(CTRL_S);
    expect(onSave.mock.calls).toEqual([
      ["root", [sonnet]],
      ["subagent", []],
    ]);
  });

  test("shift+tab wraps to Subagent and back", () => {
    const { picker, onSave } = open({ subagent: selection([sonnet]) });
    picker.handleInput(SHIFT_TAB);
    expect(drawn(picker)).toContain("[subagent]");
    picker.handleInput(CTRL_S);
    picker.handleInput(SHIFT_TAB);
    expect(drawn(picker)).toContain("[main]");
    picker.handleInput(CTRL_S);
    expect(onSave.mock.calls).toEqual([
      ["subagent", [sonnet]],
      ["root", []],
    ]);
  });

  test("save saves only the shortlist, with no default required", () => {
    const { picker, onSave } = open({ root: selection([pro, flash]) });
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", [pro, flash]);
  });

  test("an empty shortlist saves as itself when the default lives outside it", () => {
    const { picker, onSave } = open({ root: selection([], sonnet) });
    const screen = drawn(picker);
    expect(screen).toContain("default anthropic/sonnet");
    expect(screen).toContain("0 scoped");
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", []);
  });

  test("search narrows the full catalog and enter stages membership", () => {
    const { picker, onSave } = open({ root: selection([pro]) });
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
    const { picker } = open({ root: selection([pro]) });
    picker.handleInput("d");
    const screen = drawn(picker);
    expect(screen).toContain("flash");
    expect(screen).not.toContain("sonnet");
  });

  test("enter toggles membership, appending a re-enabled model rather than reordering", () => {
    const { picker, onSave } = open({ root: selection([pro, flash], pro) });
    picker.handleInput(ENTER);
    picker.handleInput(ENTER);
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", [flash, pro]);
  });

  test("ctrl+p toggles every model of the highlighted provider", () => {
    const { picker, onSave } = open({ root: selection([pro], pro) });
    picker.handleInput(CTRL_P);
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", [pro, flash]);
    picker.handleInput(CTRL_P);
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", []);
  });

  test("ctrl+a enables all without reordering, ctrl+x clears the shortlist", () => {
    const { picker, onSave } = open({ root: selection([sonnet], sonnet) });
    picker.handleInput(CTRL_A);
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", [sonnet, pro, flash]);
    picker.handleInput(CTRL_X);
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", []);
  });

  test("alt+up/down reorders the highlighted enabled model and ignores disabled rows", () => {
    const { picker, onSave } = open({ root: selection([pro, flash, sonnet], pro) });
    picker.handleInput(ALT_DOWN);
    picker.handleInput(ALT_DOWN);
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", [flash, sonnet, pro]);

    const disabled = open({ root: selection([pro], pro) });
    disabled.picker.handleInput(DOWN);
    disabled.picker.handleInput(ALT_DOWN);
    disabled.picker.handleInput(CTRL_S);
    expect(disabled.onSave).toHaveBeenLastCalledWith("root", [pro]);
  });

  test("save hands over the exact ordered draft and stays open; escape cancels", () => {
    const { picker, onSave, onCancel } = open({ root: selection([flash, pro], pro) });
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", [flash, pro]);
    expect(onCancel).not.toHaveBeenCalled();
    picker.handleInput(ESCAPE);
    expect(onCancel).toHaveBeenCalled();
  });

  test("setSaved reflects a successful save and clears the unsaved mark", () => {
    const { picker } = open({ root: selection([pro]) });
    picker.handleInput(ENTER);
    expect(drawn(picker)).toContain("unsaved");
    picker.setSaved("root", [flash]);
    const screen = drawn(picker);
    expect(screen).not.toContain("unsaved");
    expect(screen).toContain("[x] flash [deepseek]");
    expect(screen).not.toContain("[x] pro");
  });

  test("removing a default from the shortlist leaves it marked, for the host to keep", () => {
    const { picker, onSave } = open({ root: selection([sonnet, pro], sonnet) });
    picker.handleInput(ENTER);
    const screen = drawn(picker);
    expect(screen).toContain("[ ] sonnet [anthropic] (default)");
    expect(screen).toContain("default anthropic/sonnet");
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", [pro]);
  });

  test("escape cancels with no matching models and with an empty catalog", () => {
    const noMatch = open({ root: selection([pro]) });
    for (const letter of "zzz") noMatch.picker.handleInput(letter);
    expect(drawn(noMatch.picker)).toContain("no matching models");
    noMatch.picker.handleInput(ESCAPE);
    expect(noMatch.onCancel).toHaveBeenCalledTimes(1);

    const empty = open({ root: selection([]) }, []);
    expect(drawn(empty.picker)).toContain("no models available");
    empty.picker.handleInput(ESCAPE);
    expect(empty.onCancel).toHaveBeenCalledTimes(1);
  });

  test("an unavailable scoped ref is shown and can be removed", () => {
    const retired = { provider: "gone", modelId: "retired-model" };
    const { picker, onSave } = open({ root: selection([pro, retired], pro) });
    const screen = drawn(picker);
    expect(screen).toContain("[x] gone/retired-model (unavailable)");
    picker.handleInput(DOWN);
    picker.handleInput(ENTER);
    expect(drawn(picker)).not.toContain("retired-model");
    picker.handleInput(CTRL_S);
    expect(onSave).toHaveBeenLastCalledWith("root", [pro]);
  });
});
