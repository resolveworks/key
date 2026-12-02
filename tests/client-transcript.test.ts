import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { TranscriptReplica } from "../src/client-transcript.ts";
import type { TranscriptDelta } from "../src/transcript-wire.ts";

const captures = JSON.parse(
  readFileSync(new URL("./fixtures/transcript-v1/streams.json", import.meta.url), "utf8"),
) as Record<string, { event: string; data: string; expected: unknown }[]>;

const frame = {
  view: {
    conversation: { id: 1 },
    entries: [
      { id: 2, conversationId: 1, kind: "custom" },
      { id: 3, conversationId: 1, kind: "custom", extra: { payload: "settled" } },
    ],
    docs: { "custom/~doc": { items: [{ text: "draft" }] } },
  },
  stats: { contextWindow: 100, branch: "main" },
  contextTokens: 10,
};

const delta = (replica: TranscriptReplica, payload: TranscriptDelta) =>
  replica.read("delta", JSON.stringify(payload));

describe("terminal wire replica", () => {
  test.each(Object.entries(captures))("replays the host's %s capture", (_, events) => {
    const replica = new TranscriptReplica();
    for (const { event, data, expected } of events) {
      expect(replica.read(event, data)).toEqual(expected);
    }
  });

  test("appends to an unknown document without copying settled entries", () => {
    const replica = new TranscriptReplica();
    const initial = replica.read("snapshot", JSON.stringify(frame));
    const next = delta(replica, {
      ops: [
        ["a", ["docs", "custom/~doc", "items", 0, "text"], " continued"],
        ["p", ["docs", "custom/~doc", "items"], 1, 0, [null]],
      ],
    });
    expect(initial).toEqual(frame);
    expect(next).toEqual({
      ...frame,
      view: {
        ...frame.view,
        docs: { "custom/~doc": { items: [{ text: "draft continued" }, null] } },
      },
    });
    expect(next.view.entries).toBe(initial.view.entries);
    expect(next.view.conversation).toBe(initial.view.conversation);
    expect(next.stats).toBe(initial.stats);
  });

  test("trims the entry window without copying the entries that stay", () => {
    const replica = new TranscriptReplica();
    const initial = replica.read("snapshot", JSON.stringify(frame));
    const next = delta(replica, {
      ops: [
        ["p", ["entries"], 0, 1, []],
        ["s", ["before"], 2],
      ],
    });
    expect(initial).toEqual(frame);
    expect(next.view).toEqual({ ...frame.view, before: 2, entries: [frame.view.entries[1]] });
    expect(next.view.entries[0]).toBe(initial.view.entries[1]);
    expect(next.view.docs).toBe(initial.view.docs);
  });

  test("updates metadata independently of the view and preserves omitted fields", () => {
    const replica = new TranscriptReplica();
    const initial = replica.read("snapshot", JSON.stringify(frame));
    const stats = delta(replica, { ops: [], stats: { contextWindow: 200 } });
    expect(stats.stats).toStrictEqual({ contextWindow: 200 });
    expect(stats.contextTokens).toBe(initial.contextTokens);
    expect(stats.view).toBe(initial.view);

    const tokens = delta(replica, { ops: [], contextTokens: 0 });
    expect(tokens.contextTokens).toBe(0);
    expect(tokens.stats).toBe(stats.stats);
    expect(tokens.view).toBe(initial.view);
    expect(initial).toEqual(frame);
  });

  test.each([
    ["invalid metadata", { ops: [], stats: null }],
    ["no operations array", { contextTokens: 0 }],
    [
      "interned paths",
      {
        ops: [
          ["#", 0, ["before"]],
          ["s", 0, 2],
        ],
      },
    ],
    ["a missing entry window", { ops: [["d", ["entries"]]] }],
  ])("rejects a delta with %s", (_, payload) => {
    const replica = new TranscriptReplica();
    replica.read("snapshot", JSON.stringify(frame));
    expect(() => replica.read("delta", JSON.stringify(payload))).toThrow(
      /^transcript delta failed:/,
    );
  });

  test("only commits the batch when all operations succeed", () => {
    const replica = new TranscriptReplica();
    const initial = replica.read("snapshot", JSON.stringify(frame));
    expect(() =>
      delta(replica, {
        ops: [
          ["s", ["entries", 0, "kind"], "changed"],
          ["a", ["entries", 0, "absent"], "missing target"],
        ],
        stats: { contextWindow: 200 },
      }),
    ).toThrow(/^transcript delta failed:/);
    expect(initial).toEqual(frame);
    const next = delta(replica, { ops: [], contextTokens: 3 });
    expect(next).toEqual({ ...frame, contextTokens: 3 });
    expect(next.view).toBe(initial.view);
    expect(next.stats).toBe(initial.stats);
  });

  test("resets with a replacement snapshot rather than a root op", () => {
    const replica = new TranscriptReplica();
    replica.read("snapshot", JSON.stringify(frame));
    const reset = {
      view: { ...frame.view, entries: [], docs: {} },
      stats: { contextWindow: 50 },
      contextTokens: 0,
    };
    expect(() => delta(replica, { ops: [["r", reset.view]] })).toThrow(/^transcript delta failed:/);
    expect(replica.read("snapshot", JSON.stringify(reset))).toEqual(reset);
    const entry = { id: 4, conversationId: 1, kind: "custom" };
    expect(delta(replica, { ops: [["p", ["entries"], 0, 0, [entry]]] })).toEqual({
      ...reset,
      view: { ...reset.view, entries: [entry] },
    });
  });
});
