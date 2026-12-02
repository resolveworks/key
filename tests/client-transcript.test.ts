import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { TranscriptReplica } from "../src/client-transcript.ts";

const captures = JSON.parse(
  readFileSync(new URL("./fixtures/transcript-v1/streams.json", import.meta.url), "utf8"),
) as Record<string, { event: string; data: string; expected: unknown }[]>;

const frame = {
  view: {
    conversation: { id: 1 },
    entries: [{ id: 3, conversationId: 1, kind: "custom", extra: { payload: "settled" } }],
    docs: { "custom/~doc": { items: [{ text: "draft" }] } },
  },
  stats: { contextWindow: 100 },
  contextTokens: 0,
};

describe("terminal wire replica", () => {
  test.each(Object.entries(captures))("replays the host's %s capture", (_, events) => {
    const replica = new TranscriptReplica();
    for (const { event, data, expected } of events) {
      expect(replica.read(event, data)).toEqual(expected);
    }
  });

  test("patches unknown fields by JSON Pointer without copying settled entries or changing a published frame", () => {
    const replica = new TranscriptReplica();
    const initial = replica.read("snapshot", JSON.stringify(frame));
    const next = replica.read(
      "patch",
      JSON.stringify([
        { op: "replace", path: "/view/docs/custom~1~0doc/items/0/text", value: "new draft" },
        { op: "add", path: "/view/docs/custom~1~0doc/items/-", value: null },
      ]),
    );
    expect(initial).toEqual(frame);
    expect(next).toEqual({
      ...frame,
      view: { ...frame.view, docs: { "custom/~doc": { items: [{ text: "new draft" }, null] } } },
    });
    expect(next.view.entries).toBe(initial.view.entries);
    expect(next.view.conversation).toBe(initial.view.conversation);
    expect(next.stats).toBe(initial.stats);
  });

  test("rejects a patch that removes required frame metadata", () => {
    const replica = new TranscriptReplica();
    replica.read("snapshot", JSON.stringify(frame));
    expect(() => replica.read("patch", '[{"op":"remove","path":"/stats"}]')).toThrow(
      /transcript patch failed:.*\/stats/,
    );
  });

  test("only commits the batch when all operations succeed", () => {
    const replica = new TranscriptReplica();
    const initial = replica.read("snapshot", JSON.stringify(frame));
    expect(() =>
      replica.read(
        "patch",
        JSON.stringify([
          { op: "replace", path: "/view/entries/0/extra/payload", value: "changed" },
          { op: "remove", path: "/view/entries/1" },
        ]),
      ),
    ).toThrow(/transcript patch failed/);
    expect(initial).toEqual(frame);
    const next = replica.read(
      "patch",
      JSON.stringify([{ op: "replace", path: "/contextTokens", value: 3 }]),
    );
    expect(next).toEqual({ ...frame, contextTokens: 3 });
    expect(next.view).toBe(initial.view);
  });
});
