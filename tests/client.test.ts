import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import {
  type AutocompleteSuggestions,
  stripTerminalSequences,
  type Terminal,
  TUI_KEYBINDINGS,
  TuiMainScreen,
} from "@earendil-works/pi-tui";
import { type ServerType, serve } from "@hono/node-server";
import { Hono } from "hono";
import { type SSEStreamingApi, streamSSE } from "hono/streaming";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { cycle, freshCwd, inheritCwd, keybinds, open, rows, stepList } from "../src/client.ts";
import type { Summary } from "../src/host.ts";
import {
  applyScopeEdit,
  availableModelKeys,
  effectiveSelection,
  effectiveSelections,
  type ModelInfo,
  type ModelSelections,
  type ModelTarget,
  modelKey,
  modelTarget,
  nextInScope,
  type Role,
  type ScopeEdit,
} from "../src/models.ts";
import { style } from "../src/theme.ts";
import type { ThinkingDefaults } from "../src/thinking.ts";
import type { TranscriptDelta, TranscriptSnapshot } from "../src/transcript-wire.ts";

const summary = (id: number, fields: Partial<Summary> = {}): Summary => ({
  id,
  title: `task ${id}`,
  role: "root",
  cwd: "/key/repo",
  depth: 0,
  streaming: false,
  attention: false,
  inRing: false,
  ...fields,
});

const child = (id: number, name: string, fields: Partial<Summary> = {}): Summary =>
  summary(id, { depth: 1, role: "worker", title: name, cwd: `/key/worktrees/${name}`, ...fields });

const flash: ModelRef = { provider: "deepseek", modelId: "flash" };
const chat: ModelRef = { provider: "deepseek", modelId: "chat" };
const plain: ModelRef = { provider: "deepseek", modelId: "plain" };

const catalog: readonly ModelInfo[] = [
  {
    provider: "deepseek",
    id: "flash",
    name: "Flash",
    contextWindow: 128_000,
    thinkingLevel: "high",
    thinkingLevels: ["off", "minimal", "low", "medium", "high"],
  },
  {
    provider: "deepseek",
    id: "chat",
    name: "Chat",
    contextWindow: 64_000,
    thinkingLevel: "high",
    thinkingLevels: ["off", "minimal", "low", "medium", "high"],
  },
  {
    provider: "deepseek",
    id: "plain",
    name: "Plain",
    contextWindow: 32_000,
    thinkingLevel: "off",
    thinkingLevels: ["off"],
  },
];

const catalogKeys = availableModelKeys(catalog);

const stored = (scope: readonly ModelRef[], start?: ModelRef) => ({
  scope: scope.map((ref) => ({ ...ref })),
  ...(start === undefined ? {} : { default: { ...start } }),
});

const defaultSelections = (
  scope: readonly ModelRef[] = [flash, chat, plain],
  start = flash,
): ModelSelections => ({
  root: stored(scope, start),
  subagent: stored([flash], flash),
});

type Conversation = {
  readonly id: number;
  readonly role: Role;
  model: ModelRef;
  thinkingLevel: ModelThinkingLevel;
  readonly cwd: string;
};

type Logged = {
  readonly method: string;
  readonly path: string;
  readonly search: string;
  readonly body: string;
};

type WireEntry = TranscriptSnapshot["view"]["entries"][number];

const send = (
  stream: SSEStreamingApi,
  ...[event, payload]:
    | [event: "snapshot" | undefined, payload: TranscriptSnapshot]
    | [event: "delta", payload: TranscriptDelta]
) => stream.writeSSE({ event, data: JSON.stringify(payload) });

/** The client's host, faked at the HTTP surface: the model domain it reads and the endpoints it
 * writes, plus one summary and one transcript to open. */
class Fixture {
  readonly app = new Hono();
  readonly requests: Logged[] = [];
  readonly conversations = new Map<number, Conversation>();
  readonly summaryStates = new Map<number, Pick<Summary, "streaming" | "attention" | "inRing">>();
  selections: ModelSelections;
  thinking: Required<ThinkingDefaults> = { root: "high", worker: "high", researcher: "high" };
  modelDelay = 0;
  completion?: AutocompleteSuggestions;
  runError?: string;
  queuedMessages: string[] = [];
  conversationSaveDelay = 0;
  settingsSaveDelay = 0;
  rejectConversationSave = false;
  rejectSettingsSave = false;
  watch?: (stream: SSEStreamingApi) => Promise<void>;
  page?: (signal: AbortSignal) => readonly WireEntry[] | Promise<readonly WireEntry[]>;
  #server: ServerType | undefined;
  #base = "";
  #nextId = 2;
  #watchers = new Map<number, Set<() => void>>();

  constructor(
    options: {
      readonly selections?: ModelSelections;
      readonly conversation?: Partial<Conversation>;
    } = {},
  ) {
    this.selections = options.selections ?? defaultSelections();
    const conversation: Conversation = {
      id: options.conversation?.id ?? 1,
      role: options.conversation?.role ?? "root",
      model: options.conversation?.model ?? { ...flash },
      thinkingLevel: options.conversation?.thinkingLevel ?? "high",
      cwd: options.conversation?.cwd ?? "/key/repo",
    };
    this.conversations.set(conversation.id, conversation);
    this.#routes();
  }

  get base(): string {
    return this.#base;
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.#server = serve({ fetch: this.app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => {
        this.#base = `http://127.0.0.1:${info.port}`;
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => {
      if (this.#server === undefined) return resolve();
      this.#server.close(() => resolve());
    });
  }

  conversation(id = 1): Conversation {
    const conversation = this.conversations.get(id);
    if (conversation === undefined) throw new Error(`no conversation #${id}`);
    return conversation;
  }

  requestsTo(method: string, path: string): Logged[] {
    return this.requests.filter((logged) => logged.method === method && logged.path === path);
  }

  #broadcast(id: number): void {
    for (const listener of this.#watchers.get(id) ?? []) listener();
  }

  snapshot(id = 1): TranscriptSnapshot {
    const conversation = this.conversation(id);
    return {
      view: {
        conversation: { id },
        entries: [],
        docs: {
          "pi.agent": {
            cwd: conversation.cwd,
            model: { ...conversation.model },
            thinkingLevel: conversation.thinkingLevel,
          },
        },
      },
      stats: this.#stats(id),
      contextTokens: 0,
    };
  }

  #stats(id: number): { readonly contextWindow: number } {
    const model = this.conversation(id).model;
    const found = catalog.find(
      (candidate) =>
        modelKey({ provider: candidate.provider, modelId: candidate.id }) === modelKey(model),
    );
    if (found === undefined) throw new Error(`no catalog model ${model.modelId}`);
    return { contextWindow: found.contextWindow };
  }

  #summaries(): readonly Summary[] {
    return [...this.conversations.values()].map(({ id, role, cwd }) =>
      summary(id, { title: `conversation ${id}`, role, cwd, ...this.summaryStates.get(id) }),
    );
  }

  #routes(): void {
    this.app.use("*", async (c, next) => {
      const body = c.req.method === "GET" ? undefined : await c.req.raw.clone().text();
      this.requests.push({
        method: c.req.method,
        path: c.req.path,
        search: new URL(c.req.url).search,
        body: body ?? "",
      });
      await next();
    });

    this.app.get("/api/models", async (c) => {
      if (this.modelDelay > 0) await sleep(this.modelDelay);
      return c.json({
        selections: effectiveSelections(this.selections, catalogKeys),
        models: catalog.map((model) => ({
          ...model,
          thinkingLevel: model.id === "plain" ? "off" : this.thinking.root,
        })),
      });
    });

    this.app.get("/api/thinking", (c) => c.json({ defaults: this.thinking }));
    this.app.post("/api/thinking", async (c) => {
      const { role, level } = await c.req.json<{
        readonly role: keyof ThinkingDefaults;
        readonly level: ModelThinkingLevel;
      }>();
      this.thinking[role] = level;
      return c.body(null, 202);
    });

    this.app.get("/api/conversations", (c) =>
      streamSSE(c, async (stream) => {
        let sent = "";
        while (!stream.aborted) {
          const data = JSON.stringify(this.#summaries());
          if (data !== sent) {
            sent = data;
            await stream.writeSSE({ data });
          }
          await stream.sleep(25);
        }
      }),
    );

    this.app.get("/api/conversations/:id/entries", async (c) =>
      c.json({ items: (await this.page?.(c.req.raw.signal)) ?? [] }),
    );

    this.app.get("/api/conversations/:id", (c) => {
      const id = Number(c.req.param("id"));
      const watch = this.watch;
      if (watch !== undefined) return streamSSE(c, watch);
      return streamSSE(c, async (stream) => {
        let first = true;
        let dirty = true;
        const listener = (): void => {
          dirty = true;
        };
        const listeners = this.#watchers.get(id) ?? new Set<() => void>();
        listeners.add(listener);
        this.#watchers.set(id, listeners);
        stream.onAbort(() => {
          listeners.delete(listener);
        });
        while (!stream.aborted) {
          if (dirty) {
            dirty = false;
            const frame = this.snapshot(id);
            if (first) {
              first = false;
              await send(stream, "snapshot", frame);
            } else {
              await send(stream, "delta", {
                ops: [["s", ["docs", "pi.agent"], { ...frame.view.docs["pi.agent"] }]],
                stats: frame.stats,
              });
            }
          }
          await stream.sleep(20);
        }
      });
    });

    this.app.get("/api/conversations/:id/models", (c) => {
      const id = Number(c.req.param("id"));
      const conversation = this.conversation(id);
      return c.json({ role: conversation.role, model: conversation.model });
    });

    this.app.post("/api/conversations/:id/model", async (c) => {
      const id = Number(c.req.param("id"));
      const body = await c.req.json<{
        readonly provider: string;
        readonly modelId: string;
      }>();
      if (this.conversationSaveDelay > 0) await sleep(this.conversationSaveDelay);
      if (this.rejectConversationSave) return c.text("Error: save refused", 500);
      const conversation = this.conversation(id);
      conversation.model = { provider: body.provider, modelId: body.modelId };
      conversation.thinkingLevel =
        body.modelId === "plain" ? "off" : this.thinking[conversation.role];
      this.#broadcast(id);
      return c.json({ model: conversation.model, thinkingLevel: conversation.thinkingLevel });
    });

    this.app.post("/api/conversations/:id/thinking", async (c) => {
      const id = Number(c.req.param("id"));
      const { level } = await c.req.json<{ level: ModelThinkingLevel }>();
      this.conversation(id).thinkingLevel = level;
      this.#broadcast(id);
      return c.body(null, 202);
    });

    this.app.post("/api/conversations/:id/model/cycle", async (c) => {
      const id = Number(c.req.param("id"));
      const body = await c.req.json<{ readonly direction: "forward" | "backward" }>();
      const conversation = this.conversation(id);
      const { scope } = effectiveSelection(
        this.selections[modelTarget(conversation.role)],
        catalogKeys,
      );
      conversation.model = { ...nextInScope(scope, conversation.model, body.direction) };
      conversation.thinkingLevel =
        conversation.model.modelId === "plain" ? "off" : this.thinking[conversation.role];
      this.#broadcast(id);
      return c.json({ model: conversation.model, thinkingLevel: conversation.thinkingLevel });
    });

    this.app.post("/api/models/scope", async (c) => {
      const { target, ...edit } = await c.req.json<{ readonly target: ModelTarget } & ScopeEdit>();
      if (this.settingsSaveDelay > 0) await sleep(this.settingsSaveDelay);
      if (this.rejectSettingsSave) return c.text("Error: save refused", 500);
      const current = this.selections[target];
      this.selections[target] = { ...current, scope: applyScopeEdit(current?.scope ?? [], edit) };
      return c.body(null, 202);
    });

    this.app.post("/api/models/default", async (c) => {
      const body = await c.req.json<{
        readonly target: ModelTarget;
        readonly provider: string;
        readonly modelId: string;
      }>();
      if (this.settingsSaveDelay > 0) await sleep(this.settingsSaveDelay);
      if (this.rejectSettingsSave) return c.text("Error: save refused", 500);
      this.selections[body.target] = {
        ...this.selections[body.target],
        scope: this.selections[body.target]?.scope ?? [],
        default: { provider: body.provider, modelId: body.modelId },
      };
      return c.body(null, 202);
    });

    this.app.post("/api/conversations", async (c) => {
      if (this.runError !== undefined) return c.text(this.runError, 500);
      const body = await c.req.json<{
        readonly prompt: string;
        readonly cwd: string;
        readonly model?: ModelRef;
        readonly thinkingLevel?: ModelThinkingLevel;
      }>();
      const id = this.#nextId++;
      const root = this.selections.root;
      const model = body.model ?? root?.default;
      if (model === undefined) return c.text("Error: no model for root", 500);
      const thinkingLevel =
        body.thinkingLevel ?? (model.modelId === "plain" ? "off" : this.thinking.root);
      this.conversations.set(id, {
        id,
        role: "root",
        model: { ...model },
        thinkingLevel,
        cwd: body.cwd,
      });
      c.header("Location", `/api/conversations/${id}`);
      return c.json({ conversation: id, model, thinkingLevel }, 201);
    });

    this.app.post("/api/conversations/:id/messages", async (c) => {
      const id = Number(c.req.param("id"));
      this.#broadcast(id);
      return c.body(null, 202);
    });

    this.app.post("/api/conversations/:id/ack", (c) => c.body(null, 202));
    this.app.post("/api/conversations/:id/dequeue", (c) =>
      c.json({ messages: this.queuedMessages.splice(0) }),
    );
    this.app.post("/api/complete", (c) => c.json(this.completion ?? null));
  }
}

/** A terminal the TUI can drive without a tty: tests feed it keys through `send`. */
class FakeTerminal implements Terminal {
  readonly columns = 100;
  readonly rows = 30;
  readonly kittyProtocolActive = false;
  #input: ((data: string) => void) | undefined;

  start(onInput: (data: string) => void): void {
    this.#input = onInput;
  }

  stop(): void {
    this.#input = undefined;
  }

  async drainInput(): Promise<void> {}

  send(data: string): void {
    if (this.#input === undefined) throw new Error("terminal has not started");
    this.#input(data);
  }

  write(): void {}
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
  setProgramStatus(): void {}
}

const until = async (check: () => boolean, what: string, timeout = 3_000): Promise<void> => {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
};

const modelShown = (screen: string, model: string): boolean =>
  screen
    .split("\n")
    .some((line) => line.length === 100 && (line.endsWith(model) || line.includes(`${model} • `)));

/** Open the client over a fixture with a fake terminal, and hand back the keys and screen. */
const launch = async (fixture: Fixture) => {
  const terminal = new FakeTerminal();
  const tui = new TuiMainScreen(terminal);
  const session = await open(fixture.base, tui);
  const screen = (): string =>
    tui
      .render(100)
      .map((line) => stripTerminalSequences(line))
      .join("\n");
  await until(() => screen().includes("new trajectory · type to start"), "the composer's cwd");
  return { terminal, tui, session, screen };
};

/** Send one key event after a render has had a chance to settle. */
const press = async (terminal: FakeTerminal, data: string): Promise<void> => {
  terminal.send(data);
  await sleep(5);
};

const selectTranscript = async (terminal: FakeTerminal, screen: () => string): Promise<void> => {
  await press(terminal, "\x0c");
  await until(() => screen().includes("conversation 1"), "the list");
  await press(terminal, "\r");
};

const openTranscript = async (terminal: FakeTerminal, screen: () => string): Promise<void> => {
  await selectTranscript(terminal, screen);
  await until(() => screen().includes("empty transcript"), "the transcript");
};

describe("cycle", () => {
  const summaries = [
    summary(5, { streaming: true, inRing: true }),
    child(6, "six", { streaming: true }),
    summary(4),
    summary(3, { attention: true, inRing: true }),
    summary(1, { attention: true, inRing: true }),
  ];
  const draft = "fix the flaky test";

  test("a drafted composer leads the ring, wrapping in both directions", () => {
    expect(cycle(summaries, "new", 1, draft)).toBe(5);
    expect(cycle(summaries, "new", -1, draft)).toBe(1);
    expect(cycle(summaries, 1, 1, draft)).toBe("new");
    expect(cycle(summaries, 5, -1, draft)).toBe("new");
  });

  test("steps through the host's ordered ring, skipping summaries outside it", () => {
    expect(cycle(summaries, 5, 1, draft)).toBe(3);
    expect(cycle(summaries, 3, 1, draft)).toBe(1);
    expect(cycle(summaries, 3, -1, draft)).toBe(5);
    expect(cycle(summaries, 1, -1, draft)).toBe(3);
  });

  test("membership is taken from inRing, not the status flags or role", () => {
    const listed = [
      summary(8, { streaming: true }),
      child(4, "four", { inRing: true }),
      summary(6, { attention: true }),
      summary(5, { inRing: true }),
    ];
    expect(cycle(listed, "new", 1, "")).toBe(4);
    expect(cycle(listed, 4, 1, "")).toBe(5);
    expect(cycle(listed, 5, 1, "")).toBe(4);
  });

  test("from outside the ring it lands on the first conversation forward, the last back", () => {
    expect(cycle(summaries, 4, 1, draft)).toBe(5);
    expect(cycle(summaries, 4, -1, draft)).toBe(1);
  });

  test("an empty composer is no place: only the host's ring remains", () => {
    expect(cycle(summaries, 1, 1, "")).toBe(5);
    expect(cycle(summaries, 5, -1, "")).toBe(1);
    expect(cycle(summaries, 3, 1, " ")).toBe(1);
  });

  test("a lone member is its own neighbor while the composer is empty", () => {
    const lone = [summary(4), summary(3, { attention: true, inRing: true })];
    expect(cycle(lone, 3, 1, "")).toBe(3);
    expect(cycle(lone, 3, -1, "")).toBe(3);
  });

  test("a drafted composer alone is the whole ring: every step lands on it", () => {
    expect(cycle([summary(1)], "new", 1, draft)).toBe("new");
    expect(cycle([summary(1)], 1, 1, draft)).toBe("new");
  });

  test("with no host members or draft there is nowhere to go", () => {
    expect(cycle([summary(1)], 1, 1, "")).toBeUndefined();
    expect(cycle([summary(1)], "new", -1, "")).toBeUndefined();
    expect(cycle([], "new", 1, "")).toBeUndefined();
  });
});

describe("stepList", () => {
  // Three root blocks, newest first: roots 7, 2, and 1, each followed by its children.
  const tree = [summary(7), child(6, "six"), summary(2), child(4, "four"), summary(1)];

  test("n and e step one line, wrapping both ways", () => {
    expect(stepList(tree, 7, "line", 1)).toBe(6);
    expect(stepList(tree, 6, "line", -1)).toBe(7);
    expect(stepList(tree, 1, "line", 1)).toBe(7); // off the bottom onto the top
    expect(stepList(tree, 7, "line", -1)).toBe(1); // off the top onto the bottom
  });

  test("y and o step one root block, landing on its root, wrapping both ways", () => {
    expect(stepList(tree, 4, "root", -1)).toBe(7); // a child in a block, onto the block before it
    expect(stepList(tree, 6, "root", -1)).toBe(1); // a child wraps to the oldest root
    expect(stepList(tree, 6, "root", 1)).toBe(2); // a child onto the next root
    expect(stepList(tree, 2, "root", -1)).toBe(7);
    expect(stepList(tree, 1, "root", -1)).toBe(2);
    expect(stepList(tree, 7, "root", 1)).toBe(2);
    expect(stepList(tree, 4, "root", 1)).toBe(1);
    expect(stepList(tree, 1, "root", 1)).toBe(7); // the oldest wraps to the newest
  });

  test("a lone root block is its own neighbor: both ways land on its root", () => {
    const one = [summary(3), child(2, "two")];
    expect(stepList(one, 2, "root", -1)).toBe(3);
    expect(stepList(one, 3, "root", 1)).toBe(3);
  });

  test("with nothing selected it starts from the top; with nothing listed, nowhere to go", () => {
    expect(stepList(tree, undefined, "line", 1)).toBe(6);
    expect(stepList(tree, undefined, "root", 1)).toBe(2);
    expect(stepList([], undefined, "line", 1)).toBeUndefined();
    expect(stepList([], 3, "root", -1)).toBeUndefined();
  });
});

describe("rows", () => {
  const labels = (listed: readonly Summary[]) => rows(listed).map(({ label }) => label);

  test("an idle root shows just its directory name and title, with no id or description column", () => {
    const cwd = join(homedir(), "Projects/key");
    const listed = [summary(1234, { cwd, title: "rework the /list rows" })];
    expect(rows(listed)).toEqual([
      { value: "1234", label: `${style.dim("key")}  rework the /list rows` },
    ]);
  });

  test("root status colors the icon and directory name, and root titles still line up", () => {
    const listed = [
      summary(4, { cwd: "/key/elsewhere", streaming: true, attention: true, inRing: true }),
      summary(3, { attention: true, inRing: true }),
      summary(2),
    ];
    expect(labels(listed)).toEqual([
      `${style.success("● elsewhere")}  task 4`,
      `${style.warning("! repo")}${" ".repeat(7)}task 3`,
      `${style.dim("repo")}${" ".repeat(9)}task 2`,
    ]);
  });

  test("each root names its directory, while delegates keep the indent and show their roles", () => {
    const listed = [
      summary(9),
      child(10, "investigate-the-list"),
      summary(3),
      summary(2, { depth: 1, role: "researcher", title: "does SelectList paint descriptions?" }),
    ];
    expect(labels(listed)).toEqual([
      `${style.dim("repo")}  task 9`,
      `        ${style.dim("worker:")} investigate-the-list`,
      `${style.dim("repo")}  task 3`,
      `        ${style.dim("researcher:")} does SelectList paint descriptions?`,
    ]);
  });

  test("delegated status colors the icon and role, but not the title", () => {
    const listed = [
      summary(1),
      child(2, "working", { streaming: true }),
      summary(3, { depth: 1, role: "researcher", title: "researching", streaming: true }),
    ];
    expect(labels(listed)).toEqual([
      `${style.dim("repo")}  task 1`,
      `        ${style.success("● worker:")} working`,
      `        ${style.success("● researcher:")} researching`,
    ]);
  });

  test("a root without a directory has no label or place column", () => {
    expect(labels([summary(1, { cwd: undefined })])).toEqual(["task 1"]);
  });

  test("an empty list is no rows at all", () => {
    expect(rows([])).toEqual([]);
  });
});

describe("freshCwd", () => {
  test("a named path wins, whatever was open before", () => {
    expect(freshCwd("/key/elsewhere", "/key/repo")).toBe("/key/elsewhere");
    expect(freshCwd("/key/elsewhere", undefined)).toBe("/key/elsewhere");
  });

  test("a relative path starts at the old directory, deferring tilde expansion to the host", () => {
    expect(freshCwd("../elsewhere", "/key/repo")).toBe("/key/elsewhere");
    expect(freshCwd("~/elsewhere", "/key/repo")).toBe("~/elsewhere");
    expect(freshCwd("../elsewhere", "~")).toBe("~/../elsewhere");
  });

  test("unnamed, the abandoned conversation's directory is the default", () => {
    expect(freshCwd(undefined, "/key/repo")).toBe("/key/repo");
  });

  test("with nothing to inherit, a directory is required", () => {
    expect(() => freshCwd(undefined, undefined)).toThrow("choose a directory with /new <path>");
  });
});

describe("inheritCwd", () => {
  test("a root hands its own directory", () => {
    expect(inheritCwd([summary(1), child(2, "fix")], 1)).toBe("/key/repo");
  });

  test("a child hands its root's directory, not its worktree", () => {
    expect(inheritCwd([summary(1), child(2, "fix")], 2)).toBe("/key/repo");
  });

  test("a child hands its own root's directory, not the newer block's", () => {
    const listed = [
      summary(9, { cwd: "/key/other" }),
      child(10, "late"),
      summary(1),
      child(2, "fix"),
      child(3, "also"),
    ];
    expect(inheritCwd(listed, 3)).toBe("/key/repo");
    expect(inheritCwd(listed, 10)).toBe("/key/other");
  });

  test("a conversation the host never listed hands nothing", () => {
    expect(inheritCwd([summary(1)], 7)).toBeUndefined();
  });
});

describe("keybinds", () => {
  test("every override names a real pi-tui action", () => {
    // pi-tui skips an unknown action without a word, so a typo here would never fire.
    expect(Object.keys(keybinds).sort()).toEqual([
      "tui.editor.yank",
      "tui.input.copy",
      "tui.select.cancel",
    ]);
    for (const action of Object.keys(keybinds))
      expect(action in TUI_KEYBINDINGS, action).toBe(true);
  });
});

test("/new accepts a quoted host completion and a failed launch leaves the prompt typed", async () => {
  const project = mkdtempSync(join(tmpdir(), "key-client-"));
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  const fixture = new Fixture();
  const runError = "Error: not a directory: /key/my project";
  fixture.runError = runError;
  fixture.completion = {
    prefix: "../my",
    items: [{ value: '"../my project/"', label: "my project/" }],
  };
  await fixture.start();
  const { terminal, session, screen } = await launch(fixture);
  try {
    await openTranscript(terminal, screen);
    await press(terminal, "/ne");
    await until(() => screen().includes("/key/repo — start fresh"), "the command's directory hint");
    await press(terminal, "\t");
    await press(terminal, "../my");
    await press(terminal, "\t");
    await until(() => screen().includes('/new "../my project/"'), "the quoted path completion");
    expect(fixture.requestsTo("POST", "/api/complete").map(({ body }) => JSON.parse(body))).toEqual(
      [{ cwd: "/key/repo", text: "/new ../my", force: true }],
    );

    await press(terminal, "\r");
    await until(() => screen().includes("/key/my project"), "the retargeted composer");
    expect(fixture.requestsTo("POST", "/api/cwd")).toEqual([]);
    expect(fixture.requestsTo("POST", "/api/conversations")).toEqual([]);

    await press(terminal, "keep this draft");
    await press(terminal, "\r");
    await until(() => screen().includes(runError), "the run error");
    const [run] = fixture.requestsTo("POST", "/api/conversations");
    expect(JSON.parse(run.body)).toEqual({ prompt: "keep this draft", cwd: "/key/my project" });
    expect(screen()).toContain("keep this draft");
  } finally {
    session.close();
    await fixture.close();
    cwd.mockRestore();
    rmSync(project, { recursive: true, force: true });
  }
});

test("a run stays in the ring until /ack, which posts no body and leaves the view open", async () => {
  const project = mkdtempSync(join(tmpdir(), "key-client-"));
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  const fixture = new Fixture();
  fixture.summaryStates.set(1, { streaming: true, attention: true, inRing: true });
  const path = "/api/conversations/1/ack";
  const draft = "fix the flaky test";
  await fixture.start();
  const { terminal, session, screen } = await launch(fixture);
  try {
    await press(terminal, "\x0c");
    await until(() => /● repo\s+conversation 1/.test(screen()), "the running marker");
    await press(terminal, "\x0c");
    await press(terminal, draft);
    await press(terminal, "\x19");
    await until(() => screen().includes("empty transcript"), "the running conversation");

    fixture.summaryStates.set(1, { streaming: false, attention: true, inRing: true });
    await press(terminal, "\x0c");
    await until(() => /! repo\s+conversation 1/.test(screen()), "the acknowledgment marker");
    await press(terminal, "\x0f");
    expect(screen()).toContain(draft);
    await press(terminal, "\x19");
    await until(() => screen().includes("empty transcript"), "the settled conversation");
    expect(fixture.requestsTo("POST", path)).toEqual([]);

    const before = screen();
    await press(terminal, "/ack");
    await press(terminal, "\r");
    await until(() => fixture.requestsTo("POST", path).length === 1, "the acknowledgment request");
    expect(fixture.requestsTo("POST", path)).toEqual([
      { method: "POST", path, search: "", body: "" },
    ]);
    expect(screen()).toBe(before);

    await press(terminal, "\x0c");
    expect(screen()).toMatch(/! repo\s+conversation 1/);
    fixture.summaryStates.delete(1);
    await until(
      () => screen().includes("conversation 1") && !screen().includes("! repo"),
      "the host's acknowledged summary",
    );
    await press(terminal, "\x0c");
    await until(() => screen().includes("empty transcript"), "the same open conversation");
    await press(terminal, "\x19");
    expect(screen()).toContain(draft);
    await press(terminal, "\x19");
    expect(screen()).toContain(draft);
  } finally {
    session.close();
    await fixture.close();
    cwd.mockRestore();
    rmSync(project, { recursive: true, force: true });
  }
});

describe("transcript streaming", () => {
  let project: string;
  let fixture: Fixture;
  let client: Awaited<ReturnType<typeof launch>>;
  let connections: SSEStreamingApi[];

  beforeEach(async () => {
    project = mkdtempSync(join(tmpdir(), "key-client-"));
    vi.spyOn(process, "cwd").mockReturnValue(project);
    fixture = new Fixture();
    connections = [];
    fixture.watch = async (stream) => {
      connections.push(stream);
      while (!stream.aborted && !stream.closed) await stream.sleep(20);
    };
    await fixture.start();
    client = await launch(fixture);
    await selectTranscript(client.terminal, client.screen);
    await until(() => connections.length === 1, "the transcript watch");
  });

  afterEach(async () => {
    client.session.close();
    await fixture.close();
    vi.restoreAllMocks();
    rmSync(project, { recursive: true, force: true });
  });

  const userEntry = (id: number, content: string) => {
    return {
      id,
      conversationId: 1,
      kind: "pi.user",
      model: [{ role: "user", content }],
    } satisfies WireEntry;
  };

  test("watches without a query and renders live, footer, and settled changes together", async () => {
    const [stream] = connections;
    const frame = fixture.snapshot();
    expect(fixture.requestsTo("GET", "/api/conversations/1")[0].search).toBe("");
    frame.stats.branch = "stream-branch";
    frame.view.entries = [userEntry(10, "Original question")];
    frame.view.docs["pi.live"] = {
      generation: { message: { content: [{ type: "text", text: "Opening draft" }] } },
    };
    await send(stream, "snapshot", frame);
    await until(() => client.screen().includes("Opening draft"), "the live draft");
    expect(client.screen()).toContain("stream-branch");

    await send(stream, "delta", {
      ops: [["a", ["docs", "pi.live", "generation", "message", "content", 0, "text"], " extended"]],
      contextTokens: 1280,
    });
    await until(() => client.screen().includes("Opening draft extended"), "the extended draft");
    expect(client.screen()).toContain("1.0%/128k");
    expect(client.screen()).toContain("stream-branch");

    const rendered: string[] = [];
    const request = client.tui.requestRender.bind(client.tui);
    vi.spyOn(client.tui, "requestRender").mockImplementation(() => {
      rendered.push(client.screen());
      request();
    });
    const spend = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const settled = {
      id: 11,
      conversationId: 1,
      kind: "pi.assistant",
      model: [
        {
          role: "assistant",
          content: [{ type: "text", text: "Final stream answer" }],
          usage: { ...spend, totalTokens: 0, cost: { ...spend, total: 0 } },
          stopReason: "stop",
        },
      ],
    } satisfies WireEntry;
    await send(stream, "delta", {
      ops: [
        ["p", ["entries"], 1, 0, [settled]],
        ["d", ["docs", "pi.live", "generation"]],
      ],
      stats: { contextWindow: 64000 },
    });
    await until(() => client.screen().includes("Final stream answer"), "the settled answer");
    const withAnswer = rendered.filter((screen) => screen.includes("Final stream answer"));
    expect(withAnswer.length).toBeGreaterThan(0);
    for (const screen of withAnswer) {
      expect(screen.match(/Final stream answer/g)).toHaveLength(1);
      expect(screen).not.toContain("Opening draft");
      expect(screen).not.toContain("stream-branch");
      expect(screen).toContain("2.0%/64k");
    }
  });

  test("queued messages stay above the draft until placed or withdrawn", async () => {
    const [first] = connections;
    const frame = fixture.snapshot();
    frame.view.entries = [userEntry(10, "Original question")];
    frame.view.docs["pi.inbox"] = { items: [] };
    await send(first, "snapshot", frame);
    await until(() => client.screen().includes("Original question"), "the transcript");
    await press(client.terminal, "unsent draft");

    const steer = "Use pnpm\nnot npm";
    frame.view.docs["pi.inbox"].items = [
      { id: 2, mode: "steer", content: steer },
      { id: 3, mode: "write", entry: { kind: "pi.reset", head: "self" } },
      { id: 4, mode: "followUp", content: [{ type: "text", text: "Run the tests" }] },
    ];
    const { items } = frame.view.docs["pi.inbox"];
    await send(first, "delta", { ops: [["p", ["docs", "pi.inbox", "items"], 0, 0, items]] });
    await until(() => client.screen().includes("Follow-up: Run the tests"), "the queue");
    expect(client.screen()).toMatch(
      /Original question[\s\S]*Steering: Use pnpm *\n +Follow-up: Run the tests[\s\S]*unsent draft/,
    );
    expect(client.screen()).not.toContain("not npm");

    await first.close();
    await until(() => connections.length === 2, "the reconnect");
    const [, second] = connections;
    frame.stats.branch = "reconnected";
    await send(second, "snapshot", frame);
    await until(() => client.screen().includes("reconnected"), "the reconnect snapshot");
    expect(client.screen().match(/Steering: Use pnpm/g)).toHaveLength(1);

    await send(second, "delta", {
      ops: [
        ["p", ["docs", "pi.inbox", "items"], 0, items.length, []],
        ["p", ["entries"], 1, 0, [userEntry(11, steer)]],
      ],
    });
    await until(() => client.screen().includes("not npm"), "the placed message");
    expect(client.screen().match(/Use pnpm/g)).toHaveLength(1);
    expect(client.screen()).not.toMatch(/Steering:|Follow-up:|Run the tests/);
    expect(client.screen()).toContain("unsent draft");
  });

  test("Alt+Up restores queued messages above the existing draft", async () => {
    const [stream] = connections;
    const frame = fixture.snapshot();
    const first = "Use pnpm\nnot npm";
    const second = "Run the tests";
    fixture.queuedMessages = [first, second];
    frame.view.docs["pi.inbox"] = {
      items: fixture.queuedMessages.map((content, id) => ({ id: id + 1, mode: "steer", content })),
    };
    await send(stream, "snapshot", frame);
    await until(() => client.screen().includes("Alt+↑"), "the queue hint");
    await press(client.terminal, "unsent draft");
    await press(client.terminal, "\x1b[1;3A");
    await until(() => client.screen().includes("not npm"), "the restored text");
    expect(fixture.requestsTo("POST", "/api/conversations/1/dequeue")).toHaveLength(1);
    expect(fixture.requestsTo("POST", "/api/conversations/1/messages")).toEqual([]);

    await press(client.terminal, "\r");
    const messages = () => fixture.requestsTo("POST", "/api/conversations/1/messages");
    await until(() => messages().length === 1, "the restored draft being sent");
    expect(JSON.parse(messages()[0].body)).toEqual({
      prompt: `${first}\n\n${second}\n\nunsent draft`,
    });
  });

  test("a reconnect snapshot keeps known history and pages the gap before queued deltas", async () => {
    const [first] = connections;
    const frame = fixture.snapshot();
    frame.view.entries = [userEntry(10, "Known history")];
    await send(first, "snapshot", frame);
    await until(() => client.screen().includes("Known history"), "the first window");
    await first.close();
    await until(() => connections.length === 2, "the reconnect");

    const page = Promise.withResolvers<readonly WireEntry[]>();
    fixture.page = () => page.promise;
    const [, second] = connections;
    const snapshot = fixture.snapshot();
    snapshot.view.before = 14;
    snapshot.view.entries = [userEntry(15, "Reconnect window")];
    await send(second, "snapshot", snapshot);
    await send(second, "delta", {
      ops: [["p", ["entries"], 1, 0, [userEntry(16, "Queued revision")]]],
    });
    try {
      await until(() => client.screen().includes("loading missed entries"), "the history gap");
      expect(client.screen()).toContain("Known history");
      expect(client.screen()).toContain("Reconnect window");
      expect(client.screen()).not.toContain("Queued revision");
    } finally {
      page.resolve([userEntry(14, "Missed entry")]);
    }
    await until(() => client.screen().includes("Queued revision"), "the next revision");
    expect(client.screen()).toMatch(
      /Known history[\s\S]*Missed entry[\s\S]*Reconnect window[\s\S]*Queued revision/,
    );
    const [request] = fixture.requestsTo("GET", "/api/conversations/1/entries");
    expect(Object.fromEntries(new URLSearchParams(request.search))).toEqual({
      limit: "50",
      minEntryId: "11",
      maxEntryId: "14",
      order: "ascending",
    });

    await press(client.terminal, "\x0c");
    await until(() => second.aborted, "view-switch watch cancellation");
    expect(client.screen()).toContain("conversation 1");
  });

  test("leaving a transcript aborts its watch and pending history request", async () => {
    const [stream] = connections;
    const page = Promise.withResolvers<readonly WireEntry[]>();
    let pageSignal: AbortSignal | undefined;
    fixture.page = (signal) => {
      pageSignal = signal;
      return page.promise;
    };
    const frame = fixture.snapshot();
    frame.view.before = 10;
    frame.view.entries = [userEntry(11, "Newest page")];
    try {
      await send(stream, "snapshot", frame);
      await until(() => pageSignal !== undefined, "the pending earlier page");
      await press(client.terminal, "\x0c");
      await until(() => stream.aborted, "watch cancellation");
      await until(() => pageSignal?.aborted === true, "page cancellation");
      expect(client.screen()).toContain("conversation 1");
      expect(client.screen()).not.toContain("Newest page");
    } finally {
      page.resolve([]);
    }
  });

  test("a failed batch shows its error without publishing its successful prefix or later events", async () => {
    const [stream] = connections;
    await send(stream, "snapshot", fixture.snapshot());
    await until(() => client.screen().includes("empty transcript"), "the baseline");
    const failed: TranscriptDelta = {
      ops: [
        ["s", ["docs", "pi.agent", "model", "modelId"], "partial-model"],
        ["a", ["docs", "absent"], "missing target"],
      ],
    };
    const later: TranscriptDelta = { ops: [], contextTokens: 1280 };
    await stream.write(
      `event: delta\ndata: ${JSON.stringify(failed)}\n\nevent: delta\ndata: ${JSON.stringify(later)}\n\n`,
    );
    await until(() => client.screen().includes("transcript delta failed:"), "the delta failure");
    await until(() => stream.aborted, "the failed watch closing");
    expect(client.screen()).not.toContain("partial-model");
    expect(client.screen()).toContain("0.0%/128k");
    expect(modelShown(client.screen(), "flash")).toBe(true);
  });

  test("a delta before the reconnect's snapshot is a stream failure", async () => {
    const [first] = connections;
    await send(first, "snapshot", fixture.snapshot());
    await until(() => client.screen().includes("empty transcript"), "the baseline");
    await first.close();
    await until(() => connections.length === 2, "the reconnect");

    const [, second] = connections;
    await send(second, "delta", { ops: [], contextTokens: 1280 });
    await until(
      () => /transcript delta failed:.*received before a snapshot/.test(client.screen()),
      "the missing baseline error",
    );
    expect(client.screen()).toContain("0.0%/128k");
    await until(() => second.aborted, "the failed watch closing");
  });

  test("an unnamed message does not establish a transcript", async () => {
    const [stream] = connections;
    await send(stream, undefined, fixture.snapshot());
    await until(() => /transcript \S+ failed:/.test(client.screen()), "the unnamed event failure");
    expect(client.screen()).not.toContain("empty transcript");
    await until(() => stream.aborted, "the unsupported watch closing");
  });
});

describe("current model", () => {
  let project: string;

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), "key-client-"));
    vi.spyOn(process, "cwd").mockReturnValue(project);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(project, { recursive: true, force: true });
  });

  const parsed = (logged: Logged | undefined): unknown =>
    logged === undefined ? undefined : JSON.parse(logged.body);

  const modelRows = (screen: string): string[] =>
    screen
      .split("\n")
      .map((line) => line.trimStart())
      .filter((line) => /^(→ )?deepseek\/(flash|chat|plain)/.test(line));

  test("a transcript's /model lists the whole catalog and Enter changes only its model", async () => {
    const fixture = new Fixture({ selections: { root: stored([flash], flash) } });
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await openTranscript(terminal, screen);

      await press(terminal, "/model");
      await press(terminal, "\r");
      await until(
        () => fixture.requestsTo("GET", "/api/conversations/1/models").length === 1,
        "the transcript's current model",
      );
      await until(() => screen().includes("current deepseek/flash"), "the model picker");
      expect(modelRows(screen())).toEqual([
        "→ deepseek/flash (Flash) (default)",
        "deepseek/chat (Chat)",
        "deepseek/plain (Plain)",
      ]);
      expect(screen()).toContain("default deepseek/flash");

      await press(terminal, "\x1b[B");
      await press(terminal, "\r");
      await until(() => fixture.conversation().model.modelId === "chat", "the Enter switch");
      expect(parsed(fixture.requestsTo("POST", "/api/conversations/1/model").at(-1))).toEqual({
        provider: "deepseek",
        modelId: "chat",
      });
      expect(fixture.selections.root).toEqual({ scope: [flash], default: flash });
      expect(fixture.requestsTo("POST", "/api/models/default")).toEqual([]);
      expect(fixture.requestsTo("POST", "/api/models/scope")).toEqual([]);
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a current model outside the shortlist is still available to choose", async () => {
    const fixture = new Fixture({
      selections: { root: stored([flash], flash) },
      conversation: { model: { ...chat } },
    });
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await openTranscript(terminal, screen);
      await press(terminal, "/model");
      await press(terminal, "\r");
      await until(() => screen().includes("current deepseek/chat"), "the out-of-scope current");
      expect(modelRows(screen())).toHaveLength(3);

      await press(terminal, "\x1b[B");
      await press(terminal, "\r");
      await until(() => fixture.conversation().model.modelId === "plain", "the manual choice");
      expect(parsed(fixture.requestsTo("POST", "/api/conversations/1/model").at(-1))).toEqual({
        provider: "deepseek",
        modelId: "plain",
      });
      expect(fixture.selections.root).toEqual({ scope: [flash], default: flash });
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("transcript Ctrl+P steps forward and Ctrl+Shift+P back, composing rapid presses without eating a draft", async () => {
    const fixture = new Fixture();
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await openTranscript(terminal, screen);
      await press(terminal, "keep this draft");

      terminal.send("\x10");
      terminal.send("\x10");
      await until(
        () => fixture.requestsTo("POST", "/api/conversations/1/model/cycle").length === 2,
        "two forward steps",
      );
      await until(() => fixture.conversation().model.modelId === "plain", "both forward steps");
      expect(
        fixture.requestsTo("POST", "/api/conversations/1/model/cycle").map(({ body }) => body),
      ).toEqual([
        JSON.stringify({ direction: "forward" }),
        JSON.stringify({ direction: "forward" }),
      ]);
      await until(() => modelShown(screen(), "plain • thinking off"), "the updated footer");
      expect(screen()).not.toContain("model deepseek/plain");

      // Kitty reports Ctrl+Shift+P distinctly from Ctrl+P.
      await press(terminal, "\x1b[112;6u");
      await until(
        () => fixture.requestsTo("POST", "/api/conversations/1/model/cycle").length === 3,
        "one backward step",
      );
      expect(parsed(fixture.requestsTo("POST", "/api/conversations/1/model/cycle").at(-1))).toEqual(
        { direction: "backward" },
      );
      await until(() => fixture.conversation().model.modelId === "chat", "the backward step");

      // The list covers a view: Ctrl+P there must not switch the hidden conversation.
      await press(terminal, "\x0c");
      await until(() => screen().includes("conversation 1"), "the list");
      await press(terminal, "\x10");
      await sleep(50);
      expect(fixture.requestsTo("POST", "/api/conversations/1/model/cycle")).toHaveLength(3);
      await press(terminal, "\x0c");
      await until(() => screen().includes("keep this draft"), "the covered draft");

      await press(terminal, "\r");
      await until(
        () => fixture.requestsTo("POST", "/api/conversations/1/messages").length === 1,
        "the draft's message",
      );
      expect(parsed(fixture.requestsTo("POST", "/api/conversations/1/messages")[0])).toEqual({
        prompt: "keep this draft",
      });
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("Ctrl+P cycles the live shortlist without changing the current model or default", async () => {
    const retired = { provider: "retired", modelId: "gone" };
    const fixture = new Fixture({ selections: { root: stored([flash, retired, chat], flash) } });
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await openTranscript(terminal, screen);

      await press(terminal, "/scoped-models");
      await press(terminal, "\r");
      await until(() => screen().includes("[main]"), "the scope editor");
      expect(screen()).not.toContain("retired/gone");
      await press(terminal, "\r"); // remove flash
      await press(terminal, "\x1b[B"); // plain
      await press(terminal, "\r");
      await press(terminal, "\x13");
      await until(
        () => fixture.requestsTo("POST", "/api/models/scope").length === 1,
        "the live scope save",
      );
      expect(parsed(fixture.requestsTo("POST", "/api/models/scope")[0])).toEqual({
        target: "root",
        add: [plain],
        remove: [flash],
        order: [chat, plain],
      });
      expect(fixture.conversation().model).toEqual(flash);
      expect(fixture.selections.root).toEqual({ scope: [retired, chat, plain], default: flash });

      await press(terminal, "\x1b");
      await until(() => screen().includes("empty transcript"), "the transcript again");

      await press(terminal, "\x10");
      await until(
        () => fixture.requestsTo("POST", "/api/conversations/1/model/cycle").length === 1,
        "the forward live cycle",
      );
      await until(() => fixture.conversation().model.modelId === "chat", "the live shortlist head");

      await press(terminal, "\x1b[112;6u");
      await until(
        () => fixture.requestsTo("POST", "/api/conversations/1/model/cycle").length === 2,
        "the backward live cycle",
      );
      await until(() => fixture.conversation().model.modelId === "plain", "the wrapped shortlist");
      expect(fixture.selections.root?.default).toEqual(flash);
      expect(fixture.requestsTo("POST", "/api/models/default")).toEqual([]);
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a fresh /model chooses from the catalog without defaults and leaves settings untouched", async () => {
    const fixture = new Fixture({ selections: {} });
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await press(terminal, "/model");
      await press(terminal, "\r");
      await until(() => fixture.requestsTo("GET", "/api/models").length === 2, "the catalog");
      await until(() => screen().includes("current (unset)"), "the unconfigured current model");
      expect(modelRows(screen())).toHaveLength(3);

      await press(terminal, "\x1b[B");
      await press(terminal, "\r");
      await until(() => modelShown(screen(), "chat • high"), "the pending model and thinking");
      expect(fixture.selections).toEqual({});
      expect(fixture.requestsTo("POST", "/api/models/default")).toEqual([]);
      expect(fixture.requestsTo("POST", "/api/models/scope")).toEqual([]);

      await until(() => screen().includes("new trajectory · type to start"), "the launch cwd");
      await press(terminal, "next run");
      await press(terminal, "\r");
      await until(
        () => fixture.requestsTo("POST", "/api/conversations").length === 1,
        "the fresh run",
      );
      expect(parsed(fixture.requestsTo("POST", "/api/conversations")[0])).toEqual({
        prompt: "next run",
        cwd: project,
        model: chat,
      });
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("thinking defaults update a fresh composer's footer before and after choosing a model", async () => {
    const fixture = new Fixture();
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await until(() => modelShown(screen(), "flash • high"), "the initial configuration");
      await press(terminal, "/thinking-defaults");
      await press(terminal, "\r");
      await until(() => screen().includes("default high"), "the main thinking default");
      await press(terminal, "\x1b[A");
      await press(terminal, "\r");
      await until(() => screen().includes("default medium"), "the saved thinking default");
      await press(terminal, "\x1b");
      await until(
        () => modelShown(screen(), "flash • medium"),
        "the updated startup configuration",
      );

      await press(terminal, "/model");
      await press(terminal, "\r");
      await until(() => screen().includes("current deepseek/flash"), "the model menu");
      await press(terminal, "\x1b[B");
      await press(terminal, "\r");
      await until(() => modelShown(screen(), "chat • medium"), "the explicit model configuration");
      await press(terminal, "/thinking-defaults");
      await press(terminal, "\r");
      await until(() => screen().includes("default medium"), "the thinking menu");
      await press(terminal, "\x1b[A");
      await press(terminal, "\r");
      await until(() => screen().includes("default low"), "the saved low default");
      await press(terminal, "\x1b");
      await until(
        () => modelShown(screen(), "chat • low"),
        "the explicit model's new thinking level",
      );
      expect(fixture.requestsTo("POST", "/api/conversations")).toEqual([]);

      await press(terminal, "hello");
      await press(terminal, "\r");
      await until(
        () => modelShown(screen(), "chat • low"),
        "the same configuration after starting",
      );
      await until(() => screen().includes("○"), "the new transcript");
      expect(fixture.conversation(2).thinkingLevel).toBe("low");
      expect(parsed(fixture.requestsTo("POST", "/api/conversations")[0])).toEqual({
        cwd: project,
        prompt: "hello",
        model: chat,
      });
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a fresh /thinking pins the model and sends its selected level with the first prompt", async () => {
    const fixture = new Fixture();
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await press(terminal, "/thinking");
      await press(terminal, "\r");
      await until(() => screen().includes("thinking deepseek/flash"), "the pending model's levels");
      expect(screen()).toContain("host default (high)");
      expect(screen()).not.toContain("extra-high reasoning");
      await press(terminal, "\x1b[B");
      await press(terminal, "\r");
      await until(() => modelShown(screen(), "flash • thinking off"), "the pending override");
      expect(fixture.requestsTo("POST", "/api/conversations")).toEqual([]);
      expect(fixture.requestsTo("POST", "/api/thinking")).toEqual([]);

      // Another client changes the default after the pick.
      fixture.selections.root = stored([flash, chat], chat);
      await press(terminal, "hello");
      await press(terminal, "\r");
      await until(() => screen().includes("○"), "the new transcript");
      expect(parsed(fixture.requestsTo("POST", "/api/conversations")[0])).toEqual({
        cwd: project,
        prompt: "hello",
        model: flash,
        thinkingLevel: "off",
      });
      expect(fixture.conversation(2).thinkingLevel).toBe("off");

      await press(terminal, `/new ${project}`);
      await press(terminal, "\r");
      await until(() => screen().includes("new trajectory · type to start"), "the fresh composer");
      await press(terminal, "another conversation");
      await press(terminal, "\r");
      await until(() => modelShown(screen(), "chat • high"), "a conversation using the defaults");
      expect(parsed(fixture.requestsTo("POST", "/api/conversations")[1])).toEqual({
        cwd: project,
        prompt: "another conversation",
      });
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a transcript's /thinking changes only its active model's level", async () => {
    const fixture = new Fixture();
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await openTranscript(terminal, screen);
      await press(terminal, "/thinking");
      await press(terminal, "\r");
      await until(() => screen().includes("thinking deepseek/flash"), "the transcript's levels");
      expect(screen()).not.toContain("host default");
      await press(terminal, "\x1b[A");
      await press(terminal, "\r");
      await until(() => modelShown(screen(), "flash • medium"), "the updated transcript footer");
      expect(parsed(fixture.requestsTo("POST", "/api/conversations/1/thinking")[0])).toEqual({
        model: flash,
        level: "medium",
      });
      expect(fixture.requestsTo("POST", "/api/thinking")).toEqual([]);
      expect(fixture.thinking.root).toBe("high");
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a non-reasoning model shows thinking off before the first message", async () => {
    const fixture = new Fixture({ selections: defaultSelections([plain], plain) });
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await until(() => modelShown(screen(), "plain • thinking off"), "the non-reasoning default");
      await press(terminal, "/thinking");
      await press(terminal, "\r");
      await until(() => screen().includes("thinking deepseek/plain"), "the plain model's picker");
      expect(screen()).not.toContain("light reasoning");
      await press(terminal, "\x1b[B");
      await press(terminal, "\r"); // choose off explicitly
      await press(terminal, "/thinking");
      await press(terminal, "\r");
      await until(() => screen().includes("thinking deepseek/plain"), "the pinned off level");
      await press(terminal, "\x1b[A");
      await press(terminal, "\r"); // choose the host default instead
      await press(terminal, "hello");
      await press(terminal, "\r");
      await until(() => screen().includes("○"), "the new transcript");
      expect(modelShown(screen(), "plain • thinking off")).toBe(true);
      expect(parsed(fixture.requestsTo("POST", "/api/conversations")[0])).toEqual({
        cwd: project,
        prompt: "hello",
      });
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a fresh composer cycles the main shortlist from no current model", async () => {
    const fixture = new Fixture({ selections: { root: stored([chat, plain]) } });
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await press(terminal, "\x10");
      await until(
        () => fixture.requestsTo("GET", "/api/models").length === 2,
        "the live shortlist",
      );
      await until(() => modelShown(screen(), "chat"), "the first shortlist model");
      expect(screen()).not.toContain("model deepseek/chat");

      await press(terminal, "\x1b[112;6u");
      await until(() => fixture.requestsTo("GET", "/api/models").length === 3, "the backward read");
      await until(() => modelShown(screen(), "plain"), "the wrapped shortlist");
      expect(fixture.selections.root?.default).toBeUndefined();
      expect(fixture.requestsTo("POST", "/api/models/default")).toEqual([]);
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a fresh composer cycles only the effective shortlist", async () => {
    const retired = { provider: "retired", modelId: "gone" };
    const fixture = new Fixture({ selections: { root: stored([flash, retired, chat]) } });
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await press(terminal, "\x10");
      await until(() => modelShown(screen(), "flash"), "the available first model");
      await press(terminal, "\x10");
      await until(() => modelShown(screen(), "chat"), "the available neighbour");
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a one-model shortlist cycles to itself and runs that model", async () => {
    const fixture = new Fixture({ selections: { root: stored([flash], flash) } });
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await press(terminal, "\x10");
      await until(
        () => fixture.requestsTo("GET", "/api/models").length === 2,
        "the one-model cycle",
      );
      await until(() => modelShown(screen(), "flash"), "the same model's footer");
      expect(screen()).not.toContain("model deepseek/flash");

      await until(() => screen().includes("new trajectory · type to start"), "the launch cwd");
      await press(terminal, "solo");
      await press(terminal, "\r");
      await until(
        () => fixture.requestsTo("POST", "/api/conversations").length === 1,
        "the one-model run",
      );
      expect(parsed(fixture.requestsTo("POST", "/api/conversations")[0])).toMatchObject({
        prompt: "solo",
        model: flash,
      });
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a late transcript Enter does not navigate back after its picker is canceled", async () => {
    const fixture = new Fixture();
    fixture.conversationSaveDelay = 300;
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await openTranscript(terminal, screen);
      await press(terminal, "/model");
      await press(terminal, "\r");
      await until(() => screen().includes("current deepseek/flash"), "the model picker");
      await press(terminal, "\x1b[B");
      await press(terminal, "\r");
      await until(
        () => fixture.requestsTo("POST", "/api/conversations/1/model").length === 1,
        "the pending switch",
      );

      await press(terminal, "\x1b");
      await press(terminal, "\x0c");
      await until(() => screen().includes("conversation 1"), "the list");
      await until(() => fixture.conversation().model.modelId === "chat", "the delayed switch");
      await sleep(20);

      expect(screen()).toContain("conversation 1");
      expect(screen()).not.toContain("empty transcript");
      expect(fixture.selections.root?.default).toEqual(flash);
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a failed Enter keeps the transcript's model, the startup default, and the picker", async () => {
    const fixture = new Fixture();
    fixture.rejectConversationSave = true;
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await openTranscript(terminal, screen);
      await press(terminal, "/model");
      await press(terminal, "\r");
      await until(() => screen().includes("current deepseek/flash"), "the model picker");
      await press(terminal, "\x1b[B");
      await press(terminal, "\r");
      await until(
        () => fixture.requestsTo("POST", "/api/conversations/1/model").length === 1,
        "the refused switch",
      );
      await until(() => screen().includes("Error: save refused"), "the failure notice");

      expect(fixture.conversation().model).toEqual(flash);
      expect(fixture.selections.root?.default).toEqual(flash);
      expect(screen()).toContain("enter chooses");
    } finally {
      session.close();
      await fixture.close();
    }
  });
});

describe("model settings", () => {
  let project: string;

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), "key-client-"));
    vi.spyOn(process, "cwd").mockReturnValue(project);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(project, { recursive: true, force: true });
  });

  const body = (logged: Logged | undefined): unknown =>
    logged === undefined ? undefined : JSON.parse(logged.body);

  test("the fresh composer shows its configured default at the bottom right without a notice", async () => {
    const fixture = new Fixture({ selections: { root: stored([], chat) } });
    await fixture.start();
    const { session, screen } = await launch(fixture);
    try {
      await until(() => modelShown(screen(), "chat"), "the default model in the footer");
      expect(screen()).not.toContain("model deepseek/chat");
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test.each(["worker", "researcher"] as const)(
    "a %s's /model opens on Subagent and saves the shared default without switching its model",
    async (role) => {
      const fixture = new Fixture();
      fixture.conversations.set(2, {
        id: 2,
        role,
        model: { ...flash },
        thinkingLevel: "high",
        cwd: "/key/repo",
      });
      await fixture.start();
      const { terminal, session, screen } = await launch(fixture);
      try {
        await press(terminal, "\x0c");
        await until(() => screen().includes("conversation 2"), "the subagent in the list");
        await press(terminal, "\x1b[B");
        await press(terminal, "\r");
        await until(() => screen().includes("empty transcript"), "the subagent transcript");
        await press(terminal, "/model");
        await press(terminal, "\r");
        await until(() => screen().includes("[subagent]"), "the subagent model picker");
        await press(terminal, "\x1b[B");
        await press(terminal, "\x13");
        await until(() => screen().includes("default deepseek/chat"), "the saved subagent default");
        expect(body(fixture.requestsTo("POST", "/api/models/default").at(-1))).toEqual({
          target: "subagent",
          ...chat,
        });
        expect(fixture.selections.subagent?.default).toEqual(chat);
        expect(fixture.selections.root?.default).toEqual(flash);
        expect(fixture.conversation(2).model).toEqual(flash);
        expect(screen()).toContain("current deepseek/flash");
        expect(fixture.requestsTo("POST", "/api/conversations/2/model")).toEqual([]);
        await press(terminal, "\x1b");
        await until(() => modelShown(screen(), "flash • high"), "the unchanged active model");
      } finally {
        session.close();
        await fixture.close();
      }
    },
  );

  test("a refused default save keeps the picker, saved default, and active model unchanged", async () => {
    const fixture = new Fixture();
    fixture.rejectSettingsSave = true;
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await press(terminal, "/model");
      await press(terminal, "\r");
      await until(() => screen().includes("[main]"), "the model picker");
      await press(terminal, "\x1b[B");
      await press(terminal, "\x13");
      await until(() => screen().includes("Error: save refused"), "the refused default");
      expect(screen()).toContain("default deepseek/flash");
      expect(screen()).toContain("current deepseek/flash");
      expect(fixture.selections.root?.default).toEqual(flash);
      await press(terminal, "\x1b");
      await until(() => modelShown(screen(), "flash"), "the unchanged composer model");
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("/model saves both defaults independently without touching the shortlists or active model", async () => {
    const fixture = new Fixture({
      selections: { root: stored([plain]), subagent: stored([chat]) },
    });
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await press(terminal, "/model");
      await press(terminal, "\r");
      await until(() => screen().includes("[main]"), "the model picker");
      expect(screen()).toContain("default (unset)");
      expect(screen()).toContain("ctrl+s saves default");

      await press(terminal, "\x13");
      await until(() => screen().includes("default deepseek/flash"), "the saved main default");
      await press(terminal, "\t");
      await until(() => screen().includes("[subagent]"), "the subagent tab");
      expect(screen()).toContain("default (unset)");
      await press(terminal, "\x1b[B");
      await press(terminal, "\x13");
      await until(() => screen().includes("default deepseek/chat"), "the saved subagent default");

      expect(fixture.requestsTo("POST", "/api/models/default").map(body)).toEqual([
        { target: "root", ...flash },
        { target: "subagent", ...chat },
      ]);
      expect(fixture.selections).toEqual({
        root: { scope: [plain], default: flash },
        subagent: { scope: [chat], default: chat },
      });
      expect(screen()).toContain("current (unset)");
      expect(fixture.requestsTo("POST", "/api/conversations/1/model")).toEqual([]);
      expect(fixture.requestsTo("POST", "/api/models/scope")).toEqual([]);
      await press(terminal, "\x1b");
      await until(() => modelShown(screen(), "flash"), "the new main default in the footer");
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("scoped-models saves both shortlists independently, with no defaults required", async () => {
    const fixture = new Fixture({ selections: {} });
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await press(terminal, "/scoped-models");
      await press(terminal, "\r");
      await until(() => screen().includes("[main]"), "the scope editor");
      expect(screen()).toContain("default (unset)");
      expect(screen()).toContain("0 scoped");

      await press(terminal, "\x1b[B");
      await press(terminal, "\r");
      await press(terminal, "\x13");
      await until(
        () => screen().includes("1 scoped") && !screen().includes("unsaved"),
        "the saved main shortlist",
      );

      await press(terminal, "\t");
      await until(() => screen().includes("[subagent]"), "the subagent tab");
      expect(screen()).toContain("default (unset)");
      expect(screen()).toContain("0 scoped");
      await press(terminal, "\x01");
      await press(terminal, "\x13");
      await until(
        () => screen().includes("3 scoped") && !screen().includes("unsaved"),
        "the saved subagent shortlist",
      );

      expect(fixture.requestsTo("POST", "/api/models/scope").map(body)).toEqual([
        { target: "root", add: [chat], remove: [], order: [chat] },
        { target: "subagent", add: [flash, chat, plain], remove: [], order: [flash, chat, plain] },
      ]);
      expect(fixture.selections).toEqual({
        root: { scope: [chat] },
        subagent: { scope: [flash, chat, plain] },
      });
      expect(fixture.requestsTo("POST", "/api/models/default")).toEqual([]);
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("settings open on main from a transcript even with no configured defaults", async () => {
    const fixture = new Fixture({ selections: {} });
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await openTranscript(terminal, screen);
      await press(terminal, "/model");
      await press(terminal, "\r");
      await until(() => screen().includes("[main]"), "the unconfigured model picker");
      expect(screen()).toContain("default (unset)");
      expect(screen()).not.toContain("no model for root");

      await press(terminal, "\x1b");
      await until(() => screen().includes("empty transcript"), "the transcript again");
      await press(terminal, "/scoped-models");
      await press(terminal, "\r");
      await until(() => screen().includes("[main]"), "the unconfigured scope editor");
      expect(screen()).toContain("0 scoped");
      expect(screen()).not.toContain("no model for root");
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a late default save cannot overwrite a replacement view", async () => {
    const fixture = new Fixture({ selections: {} });
    fixture.settingsSaveDelay = 300;
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await press(terminal, "/model");
      await press(terminal, "\r");
      await until(() => screen().includes("[main]"), "the model picker");
      await press(terminal, "\x13");
      await until(
        () => fixture.requestsTo("POST", "/api/models/default").length === 1,
        "the pending default save",
      );

      await press(terminal, "\x1b");
      await press(terminal, "/new /key/other");
      await press(terminal, "\r");
      await until(() => screen().includes("/key/other"), "the replacement composer");
      await until(() => fixture.selections.root?.default !== undefined, "the delayed default");
      await sleep(20);

      expect(screen()).toContain("/key/other");
      expect(screen()).not.toContain("default deepseek/flash");
    } finally {
      session.close();
      await fixture.close();
    }
  });
});
