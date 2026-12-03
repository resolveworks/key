import { SelectList, stripTerminalSequences } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";
import { provider } from "../src/prompt.ts";
import { selectTheme } from "../src/theme.ts";

const signal = new AbortController().signal;

describe("provider", () => {
  test("an unforced slash line completes the client's own commands, never asking the host", async () => {
    const complete = vi.fn();
    const autocomplete = provider(complete, [
      { name: "list", description: "list past conversations", submit: vi.fn() },
    ]);
    const suggestions = await autocomplete.getSuggestions(["/li"], 0, 3, { signal });
    expect(complete).not.toHaveBeenCalled();
    expect(suggestions?.items).toEqual([
      { value: "list", label: "list", description: "list past conversations" },
    ]);
  });

  test("a live path hint shows beside the name, outside the narrow name column", async () => {
    let cwd: string | undefined;
    const autocomplete = provider(vi.fn(), [
      { name: "new", description: "start fresh", argumentHint: () => cwd, submit: vi.fn() },
    ]);
    expect((await autocomplete.getSuggestions(["/ne"], 0, 3, { signal }))?.items).toEqual([
      { value: "new", label: "new", description: "start fresh" },
    ]);

    cwd = "~/.local/share/key/worktrees/key-e01a74c8/sandbox-gitdir";
    const suggestions = await autocomplete.getSuggestions(["/new"], 0, 4, { signal });
    expect(suggestions?.items).toEqual([
      { value: "new", label: "new", description: `${cwd} — start fresh` },
    ]);

    const list = new SelectList(suggestions?.items ?? [], 5, selectTheme, {
      minPrimaryColumnWidth: 12,
      maxPrimaryColumnWidth: 32,
    });
    expect(stripTerminalSequences(list.render(90)[0] ?? "")).toContain(cwd);
  });

  test("other completions go to the host with the text before the cursor", async () => {
    const complete = vi.fn();
    const autocomplete = provider(complete, []);
    await autocomplete.getSuggestions(["look at sr"], 0, 10, { signal });
    expect(complete).toHaveBeenNthCalledWith(1, "look at sr", false, signal);

    await autocomplete.getSuggestions(["look at sr"], 0, 7, { signal });
    expect(complete).toHaveBeenNthCalledWith(2, "look at", false, signal);

    await autocomplete.getSuggestions(["/new ../wo"], 0, 10, { signal, force: true });
    expect(complete).toHaveBeenNthCalledWith(3, "/new ../wo", true, signal);
  });
});
