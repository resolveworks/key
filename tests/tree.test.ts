// The tree picker as rules: what each entry kind shows as a row, where a fork from one cuts, and
// the wiring over a fake TUI — conversation order with the newest selected, enter picking, escape
// leaving, a query narrowing.

import { homedir } from "node:os";
import type { EntryRecord } from "@earendil-works/pi-durable";
import type { TUI } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { forkable, forkPoint, row, searchText, treePicker } from "../src/tree.ts";
import { answer, call, entry, result, user } from "./harness.ts";

/** All FilterList asks of the TUI: render requests that go nowhere. */
const tui = { terminal: { rows: 24 }, requestRender: () => undefined } as unknown as TUI;

describe("row", () => {
  it("previews user text as one line", () => {
    expect(row(user(1, "fix the\n   flaky\n\nlogin flow"))).toEqual({
      label: "user · fix the flaky login flow",
    });
  });

  it("previews assistant text with the answering model beside it", () => {
    expect(row(answer(2, [{ type: "text", text: "I'll rerun it." }]))).toEqual({
      label: "assistant · I'll rerun it.",
      description: "faux/faux-1",
    });
  });

  it("names a call by the argument that identifies it, home shortened", () => {
    expect(row(call(3, "bash", { command: "pnpm\n  test" }))).toEqual({
      label: "tool call · bash pnpm test",
      description: "faux/faux-1",
    });
    expect(row(call(4, "read", { path: `${homedir()}/key/src/tree.ts` })).label).toBe(
      "tool call · read ~/key/src/tree.ts",
    );
    expect(row(call(5, "wait", {})).label).toBe("tool call · wait");
  });

  it("carries a tool result's output beside its name, errors marked in the name", () => {
    expect(row(result(6, "bash", "3 passed,\n1 failed"))).toEqual({
      label: "tool result · bash",
      description: "3 passed, 1 failed",
    });
    expect(row(result(7, "bash", "no such file", { isError: true }))).toEqual({
      label: "tool result · bash (error)",
      description: "no such file",
    });
  });

  it("labels compaction by its summary", () => {
    const summary = entry(8, "pi.compaction", [
      { role: "user", content: "Earlier: the login work.", timestamp: 0 },
    ]);
    expect(row(summary)).toEqual({ label: "compaction · Earlier: the login work." });
  });

  it("falls back to bare kind words for empty, model-less, and unknown entries", () => {
    expect(row(entry(12, "pi.assistant"))).toEqual({ label: "assistant" });
    expect(row(answer(13, [], { model: "" }))).toEqual({ label: "assistant" });
    expect(row(entry(14, "key.note"))).toEqual({ label: "key.note" });
    const note = entry(15, "key.note", [{ role: "user", content: "a placed note", timestamp: 0 }]);
    expect(row(note).label).toBe("key.note · a placed note");
  });
});

describe("searchText", () => {
  it("exposes everything the row shows: kind, text, tool name, output, model", () => {
    expect(searchText(result(20, "bash", "node 24 is out"))).toBe(
      "tool result · bash node 24 is out",
    );
    expect(searchText(answer(21, [{ type: "text", text: "Done." }]))).toBe(
      "assistant · Done. faux/faux-1",
    );
  });
});

describe("forkPoint", () => {
  it("cuts a user message before itself and hands its text back", () => {
    const entries = [
      user(1, "fix the login"),
      answer(2, [{ type: "text", text: "on it" }]),
      user(3, "and the logout"),
    ];
    expect(forkPoint(entries, entries[2])).toEqual({ at: 2, draft: "and the logout" });
  });

  it("cuts the conversation's first user message at the empty history before it", () => {
    // A real conversation opens with the prompt, then the system prompt built for it.
    const entries = [
      user(1, "fix the login"),
      entry(2, "pi.system", [{ role: "system", content: "you are key", timestamp: 0 }]),
    ];
    expect(forkPoint(entries, entries[0])).toEqual({ at: undefined, draft: "fix the login" });
  });

  it("inherits a compaction inclusively: its summary is no edit", () => {
    const summary = entry(2, "pi.compaction", [
      { role: "user", content: "Earlier: the login work.", timestamp: 0 },
    ]);
    expect(forkPoint([user(1, "fix the login"), summary], summary)).toEqual({
      at: 2,
      draft: undefined,
    });
  });

  it("inherits an answer or a tool result inclusively", () => {
    const said = answer(1, [{ type: "text", text: "done" }]);
    const ran = result(2, "bash", "3 passed");
    expect(forkPoint([said, ran], said)).toEqual({ at: 1, draft: undefined });
    expect(forkPoint([said, ran], ran)).toEqual({ at: 2, draft: undefined });
  });
});

describe("forkable", () => {
  it("is the entries in conversation order, whatever order they arrive in", () => {
    const entries = [user(3, "last"), user(1, "first"), answer(2, [{ type: "text", text: "ok" }])];
    expect(forkable(entries).map((entry) => entry.id)).toEqual([1, 2, 3]);
  });

  it("leaves system and reset out, so a trailing one is no newest fork target", () => {
    const entries = [
      user(1, "fix the login"),
      answer(2, [{ type: "text", text: "done" }]),
      entry(3, "pi.system", [{ role: "system", content: "you are key", timestamp: 0 }]),
      entry(4, "pi.reset"),
    ];
    expect(forkable(entries).map((entry) => entry.id)).toEqual([1, 2]);
    expect(forkable(entries).at(-1)?.id).toBe(2);
  });
});

describe("treePicker", () => {
  it("fills the terminal, less the filter, spacer, and scroll indicator", () => {
    const entries = Array.from({ length: 40 }, (_, index) => user(index + 1, `entry ${index + 1}`));
    const list = treePicker(
      tui,
      entries,
      () => undefined,
      () => undefined,
    );
    expect(list.render(100)).toHaveLength(24);
  });

  it("opens on the newest entry: enter picks it, escape cancels", () => {
    const picked: EntryRecord[] = [];
    let canceled = false;
    const list = treePicker(
      tui,
      [user(1, "first"), answer(2, [{ type: "text", text: "working on it" }]), user(3, "last")],
      (chosen) => picked.push(chosen),
      () => {
        canceled = true;
      },
    );
    list.handleInput("\r"); // enter
    expect(picked.map((chosen) => chosen.id)).toEqual([3]);
    list.handleInput("\x1b"); // escape
    expect(canceled).toBe(true);
  });

  it("orders oldest first: up then enter picks the second newest", () => {
    const picked: EntryRecord[] = [];
    const list = treePicker(
      tui,
      [user(1, "a"), user(2, "b"), user(3, "c")],
      (chosen) => picked.push(chosen),
      () => undefined,
    );
    list.handleInput("\x1b[A"); // up
    list.handleInput("\r"); // enter
    expect(picked.map((chosen) => chosen.id)).toEqual([2]);
  });

  it("leaves system and reset out: they are no fork targets", () => {
    const picked: EntryRecord[] = [];
    const list = treePicker(
      tui,
      [
        user(1, "a"),
        entry(2, "pi.system", [{ role: "system", content: "you are key", timestamp: 0 }]),
        entry(3, "pi.reset"),
      ],
      (chosen) => picked.push(chosen),
      () => undefined,
    );
    list.handleInput("\r"); // enter
    expect(picked.map((chosen) => chosen.id)).toEqual([1]);
  });

  it("narrows to the rows the query names", () => {
    const picked: EntryRecord[] = [];
    const list = treePicker(
      tui,
      [
        user(1, "fix login"),
        entry(2, "pi.compaction", [
          { role: "user", content: "Earlier: the login work.", timestamp: 0 },
        ]),
        result(3, "bash", "login tests pass"),
      ],
      (chosen) => picked.push(chosen),
      () => undefined,
    );
    for (const letter of "compaction") list.handleInput(letter);
    list.handleInput("\r"); // enter
    expect(picked.map((chosen) => chosen.kind)).toEqual(["pi.compaction"]);
  });
});
