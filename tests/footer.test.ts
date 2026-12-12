import type { EntryRecord, LiveState, TranscriptView } from "@earendil-works/pi-durable";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, test } from "vitest";
import { Footer, shortenHome, tokens, totals } from "../src/footer.ts";

// A run in flight: the branded task ID is the package's to allocate, so the fake view brands one.
const liveRun = { run: { taskId: 1, inputs: [], turns: 0 } } as unknown as LiveState;

const view = (
  entries: readonly EntryRecord[],
  cwd = "/key/repo",
  live = false,
  agent: { readonly modelId?: string; readonly thinkingLevel?: string } = {
    modelId: "deepseek-flash",
    thinkingLevel: "high",
  },
): TranscriptView =>
  ({
    conversation: {} as TranscriptView["conversation"],
    items: entries.map((entry) => ({ kind: "entry", entry })),
    docs: {
      "pi.agent": {
        cwd,
        ...(agent.modelId === undefined
          ? {}
          : { model: { provider: "deepseek", modelId: agent.modelId } }),
        ...(agent.thinkingLevel === undefined ? {} : { thinkingLevel: agent.thinkingLevel }),
      },
      "pi.live": live ? liveRun : undefined,
      "pi.usage": usage,
    },
  }) as unknown as TranscriptView;

const usage = {
  models: {
    "deepseek/deepseek-flash": {
      input: 1200,
      output: 340,
      cacheRead: 8600,
      cacheWrite: 200,
      totalTokens: 10340,
      cost: { input: 0.0012, output: 0.0004, cacheRead: 0.0001, cacheWrite: 0, total: 0.0017 },
    },
  },
  tools: {},
};

const answered = (input: number, cacheRead: number, timestamp = 0): EntryRecord =>
  ({
    id: 1,
    kind: "pi.assistant",
    model: [
      {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "hi" }],
        usage: {
          input,
          output: 5,
          cacheRead,
          cacheWrite: 0,
          totalTokens: input + cacheRead + 5,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        timestamp,
      },
    ],
  }) as unknown as EntryRecord;

/** A human turn, as durable records it: a `pi.user` entry carrying one user message. */
const asked = (prompt: string): EntryRecord =>
  ({
    id: 1,
    kind: "pi.user",
    model: [{ role: "user", content: prompt, timestamp: 0 }],
  }) as unknown as EntryRecord;

describe("footer", () => {
  test("token counts read as pi's compact ones", () => {
    expect([812, 6400, 21000, 1_300_000, 12_400_000].map(tokens)).toEqual([
      "812",
      "6.4k",
      "21k",
      "1.3M",
      "12M",
    ]);
  });

  test("a path inside home shows as ~, one outside it stays whole", () => {
    expect(shortenHome("/etc")).toBe("/etc");
    expect(shortenHome(process.env.HOME ?? "/")).toBe("~");
    expect(shortenHome(`${process.env.HOME ?? ""}/Projects/key`)).toBe("~/Projects/key");
  });

  test("the spend is every bucket the conversation recorded, answers and tools alike", () => {
    const bucket = (input: number, cacheRead: number, total: number) => ({
      input,
      output: 0,
      cacheRead,
      cacheWrite: 0,
      totalTokens: input + cacheRead,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
    });
    const spent = totals({
      models: { "deepseek/a": bucket(1200, 8600, 0.001), "deepseek/b": bucket(300, 400, 0.0005) },
      tools: { bash: bucket(50, 0, 0.0002) },
    } as never);
    expect(spent.input).toBe(1550);
    expect(spent.cacheRead).toBe(9000);
    expect(spent.cost.total).toBeCloseTo(0.0017);
  });

  test("two dim lines: the place and ring, then the spend and model", () => {
    const footer = new Footer();
    footer.ring = { count: 12, containsCurrent: false };
    const entries = [asked("fix the footer"), answered(1200, 8600)];
    footer.watch(
      view(entries, "/key/repo"),
      {
        branch: "main",
        contextWindow: 128_000,
      },
      9800,
    );
    const [place, spent] = footer.render(100);
    expect(stripTerminalSequences(place)).toBe(`${"/key/repo (main)".padEnd(90)}12 in ring`);
    expect(spent).toContain("↑1.2k");
    expect(spent).toContain("7.7%/128k");
    expect(stripTerminalSequences(spent)).toMatch(/deepseek-flash • high$/);
    expect(visibleWidth(spent)).toBe(100);
  });

  test("the place gives up space to the ring count on a narrow terminal", () => {
    const footer = new Footer();
    footer.ring = { count: 0, containsCurrent: false };
    footer.show("/key/repo/long/path");
    expect(footer.render(18).map(stripTerminalSequences)).toEqual(["/key...  0 in ring"]);
  });

  test("a fresh trajectory names where it would run and nothing it has spent", () => {
    const footer = new Footer();
    footer.show("/key/repo");
    expect(footer.render(80).map(stripTerminalSequences)).toEqual(["/key/repo"]);
  });

  test("a fresh trajectory shows its model and thinking exactly like an open transcript", () => {
    const footer = new Footer();
    footer.show("/key/repo", {
      model: { provider: "deepseek", modelId: "deepseek-flash" },
      thinkingLevel: "high",
    });
    expect(footer.render(80).map(stripTerminalSequences)).toEqual([
      "/key/repo",
      `${" ".repeat(59)}deepseek-flash • high`,
    ]);
    footer.show("/key/repo", {
      model: { provider: "anthropic", modelId: "sonnet" },
      thinkingLevel: "off",
    });
    expect(footer.render(80).map(stripTerminalSequences)[1]).toBe(
      `${" ".repeat(59)}sonnet • thinking off`,
    );
    expect(footer.render(4).map(stripTerminalSequences)[1]).toBe("sonn");
    footer.show("/key/repo");
    expect(footer.render(80).map(stripTerminalSequences)).toEqual(["/key/repo"]);
  });

  test("the selector owns the whole screen: showing no place, the footer draws nothing", () => {
    const footer = new Footer();
    footer.ring = { count: 1, containsCurrent: false };
    footer.show("/key/repo");
    footer.show(undefined);
    expect(footer.render(80)).toEqual([]);
  });

  test("the stats line opens with a dot: filled while the conversation streams, hollow once it settles", () => {
    const stats = { contextWindow: 128_000 };
    const footer = new Footer();
    footer.watch(view([answered(1200, 8600)], "/key/repo", true), stats, 0);
    expect(stripTerminalSequences(footer.render(100)[1] ?? "")).toMatch(/^● ↑1\.2k/);

    footer.watch(view([answered(1200, 8600)]), stats, 0);
    expect(stripTerminalSequences(footer.render(100)[1] ?? "")).toMatch(/^○ ↑1\.2k/);
  });
});
