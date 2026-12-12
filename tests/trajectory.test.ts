// The transcript as a reader sees it: every case here builds a view by hand and reads the rendered
// lines back with color stripped, so a rule is pinned as text rather than as ANSI — but the diff's
// rule is the painting itself, so that one case reads its lines whole.

import type {
  AssistantMessage,
  JsonObject,
  TextContent,
  ThinkingContent,
} from "@earendil-works/pi-ai";
import type { EntryRecord, LiveState, TranscriptView } from "@earendil-works/pi-durable";
import { type Component, stripTerminalSequences } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { diff } from "../src/theme.ts";
import { transcriptRenderer } from "../src/trajectory.ts";
import { answer, call, entry, result, usage, user } from "./harness.ts";

const WIDTH = 80;

function view(entries: readonly EntryRecord[], live?: LiveState): TranscriptView {
  return {
    conversation: {} as TranscriptView["conversation"],
    items: entries.map((item) => ({ kind: "entry", entry: item })),
    docs: live ? { "pi.live": live } : {},
  };
}

function generation(content: (TextContent | ThinkingContent)[]): LiveState {
  return {
    generation: {
      attempt: 1,
      message: {
        role: "assistant",
        content,
        api: "openai-completions",
        provider: "deepseek",
        model: "deepseek-flash",
        usage,
        stopReason: "stop",
        timestamp: 0,
      },
    },
  };
}

/** Every line the reader sees, each with its trailing padding removed. */
function readLines(components: readonly Component[], width = WIDTH): string[] {
  return components
    .flatMap((block) => block.render(width))
    .map((line) => stripTerminalSequences(line).trimEnd());
}

function lines(conversation: TranscriptView): string[] {
  return readLines(transcriptRenderer()(conversation));
}

function text(conversation: TranscriptView): string {
  return lines(conversation).join("\n");
}

describe("transcript", () => {
  it("reuses settled components as live text changes, and they still wrap at a new width", () => {
    const transcript = transcriptRenderer();
    const settled = view([answer(1, [{ type: "text", text: "please fix the test" }])]);
    const stream = (text: string) =>
      transcript({ ...settled, docs: { "pi.live": generation([{ type: "text", text }]) } });
    const first = stream("a draft");
    const next = stream("a longer draft");
    const prefix = transcript(settled);
    for (const [index, component] of prefix.entries()) {
      expect(first[index]).toBe(component);
      expect(next[index]).toBe(component);
    }
    expect(readLines(first)).toEqual([" please fix the test", "", " a draft", ""]);
    expect(readLines(next)).toEqual([" please fix the test", "", " a longer draft", ""]);
    expect(readLines(next.slice(0, prefix.length), 12)).toEqual([" please fix", " the test", ""]);
    expect(readLines(prefix)).toEqual([" please fix the test", ""]);
  });

  it("refreshes the call index and settled rows when backfill answers a call", () => {
    const transcript = transcriptRenderer();
    const running = call(1, "read", { path: "README.md" });
    const reply = answer(3, [{ type: "text", text: "Done." }]);
    const waiting = view([running, reply]);
    const before = transcript({
      ...waiting,
      items: [
        waiting.items[0],
        { kind: "gap", after: running.id, upTo: reply.id },
        waiting.items[1],
      ],
    });
    const after = transcript(view([running, result(2, "read", "contents"), reply]));
    expect(after[0]).not.toBe(before[0]);
    const visible = (components: readonly Component[]) =>
      readLines(components)
        .map((row) => row.trim())
        .filter(Boolean);
    expect(visible(before)).toEqual(["read README.md", "── loading missed entries ──", "Done."]);
    expect(visible(after)).toEqual(["read README.md", "contents", "Done."]);
  });

  it("a user message renders as a box with its text", () => {
    const rows = lines(view([user(1, "fix the failing test")]));
    expect(rows.some((row) => row.includes("fix the failing test"))).toBe(true);
  });

  it("thinking appears above the reply", () => {
    const rendered = text(
      view([
        answer(1, [
          { type: "thinking", thinking: "The test is flaky." },
          { type: "text", text: "The fix is to await the promise." },
        ]),
      ]),
    );
    const thinking = rendered.indexOf("The test is flaky.");
    const reply = rendered.indexOf("The fix is to await the promise.");
    expect(thinking).toBeGreaterThanOrEqual(0);
    expect(reply).toBeGreaterThan(thinking);
  });

  it("a settled tool call shows its title and hides all but the last lines", () => {
    const rows = lines(
      view([call(1, "bash", { command: "pnpm test" }), result(2, "bash", "1\n2\n3\n4\n5\n6\n7")]),
    ).map((row) => row.trim());
    expect(rows).toContain("bash pnpm test");
    expect(rows).toContain("... (2 earlier lines)");
    expect(rows).not.toContain("1");
    expect(rows).not.toContain("2");
    expect(
      rows.filter((row) => row === "3" || row === "4" || row === "5" || row === "6" || row === "7"),
    ).toHaveLength(5);
  });

  it("a tool call is titled by its identifying argument", () => {
    const titled = (args: JsonObject): string =>
      text(view([call(1, "tool", args), result(2, "tool", "ok")]));
    expect(titled({ command: "ls -la", path: "/tmp", pattern: "x" })).toContain("tool ls -la");
    expect(titled({ path: "/tmp", pattern: "x", query: "fallback" })).toContain("tool /tmp");
    expect(titled({ pattern: "TODO", query: "fallback" })).toContain("tool TODO");
    expect(titled({ query: "fallback" })).toContain("tool fallback");
  });

  it.each<{ args: JsonObject; title: string }>([
    {
      args: { description: " \tInvestigate transcript reconnects\n", role: " researcher " },
      title: "delegate researcher: Investigate transcript reconnects",
    },
    {
      args: { role: "worker", description: "Fix transcript reconnects" },
      title: "delegate worker: Fix transcript reconnects",
    },
    { args: { role: "worker" }, title: "delegate worker" },
    { args: { role: "worker", description: " \t\n" }, title: "delegate worker" },
    { args: { role: "worker", description: 42 }, title: "delegate worker" },
    { args: { description: "Fix reconnects" }, title: "delegate Fix reconnects" },
    { args: { role: " \t", description: "Fix reconnects" }, title: "delegate Fix reconnects" },
    { args: { role: 42, description: "Fix reconnects" }, title: "delegate Fix reconnects" },
    { args: {}, title: "delegate" },
    { args: { role: " \t", description: "" }, title: "delegate" },
    { args: { role: 42, description: null }, title: "delegate" },
  ])("running and settled delegate calls show '$title' for $args", ({ args, title }) => {
    const delegation = call(1, "delegate", {
      prompt: "Full assignment not meant for the title",
      name: "reconnects",
      ...args,
    });
    const visible = (entries: EntryRecord[]): string[] =>
      lines(view(entries))
        .map((row) => row.trim())
        .filter(Boolean);
    expect(visible([delegation])).toEqual([title]);
    expect(visible([delegation, result(2, "delegate", "ok")])).toEqual([title, "ok"]);
  });

  it("an edit renders its diff, each line painted by what it does", () => {
    const rows = transcriptRenderer()(
      view([
        call(1, "edit", { path: "src/a.ts" }),
        result(2, "edit", "ok", {
          details: { diff: " 1 const a = 1;\n-2 const b = 2;\n+2 const b = 3;" },
        }),
      ]),
    ).flatMap((block) => block.render(WIDTH));
    const painted = (line: string): string | undefined =>
      rows.find((row) => stripTerminalSequences(row).includes(line));
    expect(painted("-2 const b = 2;")).toContain(diff.removed("-2 const b = 2;"));
    expect(painted("+2 const b = 3;")).toContain(diff.added("+2 const b = 3;"));
    expect(painted(" 1 const a = 1;")).toContain(diff.context(" 1 const a = 1;"));
  });

  it("a call with no result yet keeps its running box, with the command it runs", () => {
    const running = text(
      view([call(1, "bash", { command: "pnpm test" })], {
        generation: { attempt: 1 },
      }),
    );
    expect(running).toContain("bash pnpm test");
    expect(running).not.toContain("empty transcript");
  });

  it("thinking still being written shows while the generation runs", () => {
    const live = view(
      [user(1, "fix it")],
      generation([{ type: "thinking", thinking: "Reading the failing test first." }]),
    );
    const rendered = text(live);
    expect(rendered).toContain("Reading the failing test first.");
    expect(rendered).not.toContain("empty transcript");
  });

  it("a call whose result landed shows its title once, with the output beneath", () => {
    const rows = lines(
      view([call(1, "bash", { command: "pnpm test" }), result(2, "bash", "ok")]),
    ).map((row) => row.trim());
    expect(rows.filter((row) => row === "bash pnpm test")).toHaveLength(1);
    expect(rows).toContain("ok");
  });

  it("a failed, aborted, or truncated answer says so", () => {
    const failure = (stopReason: AssistantMessage["stopReason"]): string =>
      text(view([answer(1, [{ type: "text", text: "partial answer" }], { stopReason })]));
    expect(failure("error")).toContain("Error: Unknown error");
    expect(failure("aborted")).toContain("Operation aborted");
    // An abort lands before the model says anything more often than after: the line needs no content.
    expect(text(view([answer(1, [], { stopReason: "aborted" })]))).toContain("Operation aborted");
    expect(failure("length")).toContain("Response was truncated before completion.");
    expect(failure("stop")).not.toContain("Error");
    expect(failure("toolUse")).not.toMatch(/aborted|truncated|Error/);
  });

  it("an empty transcript says so", () => {
    expect(text(view([]))).toContain("empty transcript");
  });

  it("a transcript ends with a blank line, never flush against the prompt", () => {
    expect(lines(view([user(1, "hello")])).at(-1)).toBe("");
  });

  it("a reset and a compaction each render a note", () => {
    expect(text(view([entry(1, "pi.reset")]))).toContain("context reset");
    expect(text(view([entry(1, "pi.compaction")]))).toContain("compacted");
  });
});
