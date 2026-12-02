import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import {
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
import { dot } from "../src/footer.ts";
import type { Summary } from "../src/host.ts";
import { type ModelInfo, modelKey, nextInScope, type RoleModels } from "../src/models.ts";
import { style } from "../src/theme.ts";
import type { ThinkingDefaults } from "../src/thinking.ts";
import type { TranscriptSnapshotV1 } from "../src/transcript-wire.ts";

const summary = (id: number, attention: boolean, depth = 0, streaming = false): Summary => ({
  id,
  title: `task ${id}`,
  role: "root",
  cwd: "/key/repo",
  depth,
  streaming,
  attention,
});

/** A delegated child's conversation, as the host lists it: depth 1 under its root, its cwd the
 * worktree its name minted — elsewhere than the checkout it was cut from. */
const child = (id: number, name: string, attention = false, streaming = false): Summary => ({
  ...summary(id, attention, 1, streaming),
  role: "worker",
  title: name,
  cwd: `/key/worktrees/${name}`,
});

/** A researcher's conversation, as the host lists it: depth 1 under its root, in the root's own
 * directory. */
const researcherChild = (id: number, name: string, attention = false): Summary => ({
  ...summary(id, attention, 1),
  role: "researcher",
  title: name,
});

// The host lists by root block, newest root first; only conversations that need a human join the
// ring. The composer joins it too only while a trajectory is being written in it — an empty
// `/new` is no place at all.
const summaries = [summary(5, true), summary(4, false), summary(3, true), summary(1, true)];
const draft = "fix the flaky test";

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
  },
  { provider: "deepseek", id: "chat", name: "Chat", contextWindow: 64_000, thinkingLevel: "high" },
  { provider: "deepseek", id: "plain", name: "Plain", contextWindow: 32_000, thinkingLevel: "off" },
];

type StoredRoles = RoleModels;

const stored = (scope: readonly ModelRef[], start?: ModelRef) => ({
  scope: scope.map((ref) => ({ ...ref })),
  ...(start === undefined ? {} : { default: { ...start } }),
});

const roles = (scope: readonly ModelRef[] = [flash, chat, plain], start = flash): StoredRoles => ({
  root: stored(scope, start),
  worker: stored([flash], flash),
  researcher: stored([flash], flash),
});

type Conversation = {
  readonly id: number;
  readonly role: "root" | "worker" | "researcher";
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

type WireEntry = TranscriptSnapshotV1["view"]["entries"][number];

const send = (stream: SSEStreamingApi, event: string | undefined, payload: unknown) =>
  stream.writeSSE({ event, data: JSON.stringify(payload) });

/** The client's host, faked at the HTTP surface: the model domain it reads and the endpoints it
 * writes, plus one summary and one transcript to open. */
class Fixture {
  readonly app = new Hono();
  readonly requests: Logged[] = [];
  readonly conversations = new Map<number, Conversation>();
  roles: StoredRoles;
  thinking: Required<ThinkingDefaults> = { root: "high", worker: "high", researcher: "high" };
  modelDelay = 0;
  cwdDelay = 0;
  conversationSaveDelay = 0;
  roleSaveDelay = 0;
  rejectConversationSave = false;
  rejectRoleSave = false;
  watch?: (stream: SSEStreamingApi) => Promise<void>;
  page?: (signal: AbortSignal) => readonly WireEntry[] | Promise<readonly WireEntry[]>;
  #server: ServerType | undefined;
  #base = "";
  #nextId = 2;
  #watchers = new Map<number, Set<() => void>>();

  constructor(
    options: { readonly roles?: StoredRoles; readonly conversation?: Partial<Conversation> } = {},
  ) {
    this.roles = options.roles ?? roles();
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

  snapshot(id = 1): TranscriptSnapshotV1 {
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
    return [...this.conversations.values()].map((conversation) => ({
      id: conversation.id,
      title: `conversation ${conversation.id}`,
      role: conversation.role,
      cwd: conversation.cwd,
      depth: 0,
      streaming: false,
      attention: false,
    }));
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

    this.app.post("/api/cwd", async (c) => {
      const body = await c.req.json<{ readonly path: string; readonly cwd?: string }>();
      if (this.cwdDelay > 0) await sleep(this.cwdDelay);
      return c.json({ cwd: body.path });
    });

    this.app.get("/api/models", async (c) => {
      if (this.modelDelay > 0) await sleep(this.modelDelay);
      return c.json({
        roles: this.roles,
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
              await send(stream, "patch", [
                { op: "replace", path: "/view/docs/pi.agent", value: frame.view.docs["pi.agent"] },
                { op: "replace", path: "/stats", value: frame.stats },
              ]);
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

    this.app.post("/api/conversations/:id/model/cycle", async (c) => {
      const id = Number(c.req.param("id"));
      const body = await c.req.json<{ readonly direction: "forward" | "backward" }>();
      const conversation = this.conversation(id);
      const scope = this.roles[conversation.role]?.scope ?? [];
      conversation.model = { ...nextInScope(scope, conversation.model, body.direction) };
      conversation.thinkingLevel =
        conversation.model.modelId === "plain" ? "off" : this.thinking[conversation.role];
      this.#broadcast(id);
      return c.json({ model: conversation.model, thinkingLevel: conversation.thinkingLevel });
    });

    this.app.post("/api/models/roles/scope", async (c) => {
      const body = await c.req.json<{
        readonly role: "root" | "worker" | "researcher";
        readonly scope: readonly ModelRef[];
      }>();
      if (this.roleSaveDelay > 0) await sleep(this.roleSaveDelay);
      if (this.rejectRoleSave) return c.text("Error: save refused", 500);
      this.roles[body.role] = {
        ...this.roles[body.role],
        scope: body.scope.map((ref) => ({ ...ref })),
      };
      return c.body(null, 202);
    });

    this.app.post("/api/models/roles/default", async (c) => {
      const body = await c.req.json<{
        readonly role: "root" | "worker" | "researcher";
        readonly provider: string;
        readonly modelId: string;
      }>();
      if (this.roleSaveDelay > 0) await sleep(this.roleSaveDelay);
      if (this.rejectRoleSave) return c.text("Error: save refused", 500);
      this.roles[body.role] = {
        ...this.roles[body.role],
        scope: this.roles[body.role]?.scope ?? [],
        default: { provider: body.provider, modelId: body.modelId },
      };
      return c.body(null, 202);
    });

    this.app.post("/api/run", async (c) => {
      const body = await c.req.json<{
        readonly prompt: string;
        readonly cwd: string;
        readonly model?: ModelRef;
      }>();
      const id = this.#nextId++;
      const root = this.roles.root;
      const model = body.model ?? root?.default;
      if (model === undefined) return c.text("Error: no default for role root", 500);
      this.conversations.set(id, {
        id,
        role: "root",
        model: { ...model },
        thinkingLevel: model.modelId === "plain" ? "off" : this.thinking.root,
        cwd: body.cwd,
      });
      return c.json({ conversation: id }, 202);
    });

    this.app.post("/api/conversations/:id/messages", async (c) => {
      const id = Number(c.req.param("id"));
      this.#broadcast(id);
      return c.body(null, 202);
    });

    this.app.post("/api/complete", async (c) => {
      return c.json(null);
    });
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
  test("a drafted composer leads the ring, then the conversations needing attention", () => {
    expect(cycle(summaries, "new", 1, draft)).toBe(5); // forward from the composer: the newest attention
    expect(cycle(summaries, "new", -1, draft)).toBe(1); // back from the composer: the oldest attention
    expect(cycle(summaries, 1, 1, draft)).toBe("new"); // forward off the oldest wraps onto the composer
    expect(cycle(summaries, 5, -1, draft)).toBe("new"); // back off the newest wraps onto the composer
  });

  test("from an attention conversation it steps to the attention neighbor, wrapping both ways", () => {
    expect(cycle(summaries, 5, 1, draft)).toBe(3);
    expect(cycle(summaries, 3, 1, draft)).toBe(1);
    expect(cycle(summaries, 3, -1, draft)).toBe(5);
    expect(cycle(summaries, 1, -1, draft)).toBe(3);
  });

  test("the ring follows the list's order across root blocks", () => {
    // Two root blocks, newest first: each root with an attention child beneath it.
    const tree = [
      summary(2, true),
      child(5, "five", true),
      summary(1, true),
      child(3, "three", true),
    ];
    expect(cycle(tree, 5, 1, draft)).toBe(1); // off the newer block into the older one
    expect(cycle(tree, 3, 1, draft)).toBe("new"); // off the oldest, onto the composer
  });

  test("from a settled conversation it lands on the first attention forward, the last back", () => {
    expect(cycle(summaries, 4, 1, "")).toBe(5);
    expect(cycle(summaries, 4, -1, "")).toBe(1);
  });

  test("an empty composer is no place: the ring is the attention conversations alone", () => {
    expect(cycle(summaries, 1, 1, "")).toBe(5); // off the oldest wraps onto the newest
    expect(cycle(summaries, 5, -1, "")).toBe(1);
    expect(cycle(summaries, 3, 1, " ")).toBe(1); // whitespace is nothing typed
  });

  test("a lone attention conversation is its own neighbor while the composer is empty", () => {
    const lone = [summary(4, false), summary(3, true)];
    expect(cycle(lone, 3, 1, "")).toBe(3);
    expect(cycle(lone, 3, -1, "")).toBe(3);
  });

  test("a drafted composer alone is the whole ring: every step lands on it", () => {
    const finished = [summary(2, false), summary(1, false)];
    expect(cycle(finished, "new", 1, draft)).toBe("new");
    expect(cycle(finished, 1, 1, draft)).toBe("new");
  });

  test("nothing needs attention — nothing marked, nothing drafted — is nowhere to go", () => {
    const finished = [summary(2, false), summary(1, false)];
    expect(cycle(finished, 1, 1, "")).toBeUndefined();
    expect(cycle(finished, "new", -1, "")).toBeUndefined();
    expect(cycle([], "new", 1, "")).toBeUndefined();
  });
});

describe("stepList", () => {
  // Three root blocks, newest first: roots 7, 2, and 1, each followed by its children.
  const tree = [
    summary(7, false),
    child(6, "six"),
    summary(2, false),
    child(4, "four"),
    summary(1, false),
  ];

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
    const one = [summary(3, false), child(2, "two")];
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
  const warning = style.warning("!");
  const worker = style.dim("worker:");
  const researcher = style.dim("researcher:");
  const labels = (listed: readonly Summary[]) => rows(listed).map(({ label }) => label);
  /** The column a row's title starts in, styles aside. */
  const start = (label: string, title: string): number =>
    stripTerminalSequences(label).indexOf(title);

  test("a row is one line — place, mark, title — with no id and no description column", () => {
    const listed = [{ ...summary(1234, false), title: "rework the /list rows" }];
    expect(rows(listed)).toEqual([
      { value: "1234", label: `${style.dim("repo")}  ${dot(false)}   rework the /list rows` },
    ]);
    // The id is an internal counter: no row spells it.
    expect(labels(listed).some((label) => label.includes("1234"))).toBe(false);
  });

  test("the place is the root's own directory; the rows below it are blanks of the same width", () => {
    const listed = [
      { ...summary(9, false), title: "rework the /list rows" },
      { ...child(10, "list-rows"), title: "does SelectList paint descriptions?" },
    ];
    expect(labels(listed)).toEqual([
      `${style.dim("repo")}  ${dot(false)}   rework the /list rows`,
      // The place column (4 + its gap) and the depth indent precede the role and title.
      `        ${dot(false)}   ${worker} does SelectList paint descriptions?`,
    ]);
    // A child's own directory is its worktree, and appears nowhere in the list.
    expect(labels(listed).some((label) => label.includes("worktrees"))).toBe(false);
  });

  test("two roots in one directory both say its place, and their titles start together", () => {
    const listed = [
      { ...summary(9, false), cwd: "/key/elsewhere", title: "the newer" },
      child(10, "late"),
      { ...summary(3, false), cwd: "/key/elsewhere", title: "the older" },
      child(2, "fix"),
    ];
    expect(labels(listed)).toEqual([
      `${style.dim("elsewhere")}  ${dot(false)}   the newer`,
      `${" ".repeat(11)}  ${dot(false)}   ${worker} late`,
      `${style.dim("elsewhere")}  ${dot(false)}   the older`,
      `${" ".repeat(11)}  ${dot(false)}   ${worker} fix`,
    ]);
  });

  test("a place is a directory's own name, however long the path above it", () => {
    const cwd = join(homedir(), "Projects/key");
    expect(labels([{ ...summary(1, false), cwd }])).toEqual([
      `${style.dim("key")}  ${dot(false)}   task 1`,
    ]);
  });

  test("a narrower place pads to the widest, so titles start in one column", () => {
    const listed = [
      { ...summary(4, false), cwd: "/key/elsewhere", title: "the newer" },
      { ...summary(3, false), cwd: "/key/repo", title: "the older" },
    ];
    const drawn = labels(listed);
    expect(drawn[1]).toBe(`${style.dim("repo".padEnd(9))}  ${dot(false)}   the older`);
    expect(start(drawn[0], "the newer")).toBe(start(drawn[1], "the older"));
  });

  test("the dot streams and the bang asks; the bang's empty slot keeps the title in its column", () => {
    const root = summary(1, false);
    const quiet = labels([root, child(6, "quiet", false, true)])[1];
    const asked = labels([root, child(7, "asked", true, true)])[1];
    expect(quiet).toBe(`        ${dot(true)}   ${worker} quiet`);
    expect(asked).toBe(`        ${dot(true)} ${warning} ${worker} asked`);
    expect(start(quiet, "quiet")).toBe(start(asked, "asked"));
  });

  test("delegated roles are readable labels ahead of the title", () => {
    // The label is the role the host assigned, never something a title suggests: a worker named
    // after an investigation is still a worker, and a researcher asked a question is a researcher.
    const listed: readonly Summary[] = [
      child(1, "investigate-the-list"),
      researcherChild(2, "does SelectList paint descriptions?"),
    ];
    expect(labels(listed)).toEqual([
      `  ${dot(false)}   ${worker} investigate-the-list`,
      `  ${dot(false)}   ${researcher} does SelectList paint descriptions?`,
    ]);
  });

  test("a root has no role label or reserved role column", () => {
    const listed: readonly Summary[] = [
      { ...summary(1, false), title: "first root" },
      { ...child(2, "list-rows"), title: "list-rows" },
      { ...summary(3, false), title: "second root" },
    ];
    const drawn = labels(listed);
    expect(drawn).toEqual([
      `${style.dim("repo")}  ${dot(false)}   first root`,
      `        ${dot(false)}   ${worker} list-rows`,
      `${style.dim("repo")}  ${dot(false)}   second root`,
    ]);
  });

  test("a delegated row keeps its streaming dot and its bang", () => {
    const root = summary(1, false);
    const listed: readonly Summary[] = [
      root,
      { ...researcherChild(2, "asked", true), streaming: true },
    ];
    expect(labels(listed)[1]).toBe(`        ${dot(true)} ${warning} ${researcher} asked`);
  });

  test("while no root has a directory, no place column and no gap precede the mark", () => {
    expect(labels([{ ...summary(1, false), cwd: undefined }])).toEqual([`${dot(false)}   task 1`]);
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

  test("unnamed, the abandoned conversation's directory is the default", () => {
    expect(freshCwd(undefined, "/key/repo")).toBe("/key/repo");
  });

  test("with nothing to inherit, a directory is required", () => {
    expect(() => freshCwd(undefined, undefined)).toThrow("choose a directory with /new <path>");
  });
});

describe("inheritCwd", () => {
  test("a root hands its own directory", () => {
    expect(inheritCwd([summary(1, true), child(2, "fix")], 1)).toBe("/key/repo");
  });

  test("a child hands its root's directory, not its worktree", () => {
    expect(inheritCwd([summary(1, true), child(2, "fix")], 2)).toBe("/key/repo");
  });

  test("a child hands its own root's directory, not the newer block's", () => {
    const listed = [
      { ...summary(9, true), cwd: "/key/other" },
      child(10, "late"),
      summary(1, false),
      child(2, "fix", true),
      child(3, "also"),
    ];
    expect(inheritCwd(listed, 3)).toBe("/key/repo");
    expect(inheritCwd(listed, 10)).toBe("/key/other");
  });

  test("a conversation the host never listed hands nothing", () => {
    expect(inheritCwd([summary(1, true)], 7)).toBeUndefined();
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

  const userEntry = (id: number, content: string): WireEntry => ({
    id,
    conversationId: 1,
    kind: "pi.user",
    model: [{ role: "user", content }],
  });

  test("opts in and renders live, footer, and settled changes together", async () => {
    const [stream] = connections;
    const frame = fixture.snapshot();
    expect(fixture.requestsTo("GET", "/api/conversations/1")[0].search).toBe(
      "?stream=json-patch-v1",
    );
    frame.stats.branch = "stream-branch";
    frame.view.entries = [userEntry(10, "Original question")];
    frame.view.docs["pi.live"] = {
      generation: { message: { content: [{ type: "text", text: "Opening draft" }] } },
    };
    await send(stream, "snapshot", frame);
    await until(() => client.screen().includes("Opening draft"), "the live draft");
    expect(client.screen()).toContain("stream-branch");

    await send(stream, "patch", [
      {
        op: "replace",
        path: "/view/docs/pi.live/generation/message/content/0/text",
        value: "Updated draft",
      },
      { op: "replace", path: "/contextTokens", value: 1280 },
    ]);
    await until(() => client.screen().includes("Updated draft"), "the patched draft");
    expect(client.screen()).toContain("1.0%/128k");
    expect(client.screen()).toContain("stream-branch");

    const rendered: string[] = [];
    const request = client.tui.requestRender.bind(client.tui);
    vi.spyOn(client.tui, "requestRender").mockImplementation(() => {
      rendered.push(client.screen());
      request();
    });
    const spend = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const settled: WireEntry = {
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
    };
    await send(stream, "patch", [
      { op: "replace", path: "/view/entries", value: [...frame.view.entries, settled] },
      { op: "remove", path: "/view/docs/pi.live/generation" },
      { op: "replace", path: "/stats", value: { contextWindow: 64000 } },
    ]);
    await until(() => client.screen().includes("Final stream answer"), "the settled answer");
    const withAnswer = rendered.filter((screen) => screen.includes("Final stream answer"));
    expect(withAnswer.length).toBeGreaterThan(0);
    for (const screen of withAnswer) {
      expect(screen.match(/Final stream answer/g)).toHaveLength(1);
      expect(screen).not.toContain("Updated draft");
      expect(screen).not.toContain("stream-branch");
      expect(screen).toContain("2.0%/64k");
    }
  });

  test("a reconnect snapshot keeps known history and pages the gap before queued patches", async () => {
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
    await send(second, "patch", [
      { op: "add", path: "/view/entries/-", value: userEntry(16, "Queued revision") },
    ]);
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
    const failed = [
      { op: "replace", path: "/view/docs/pi.agent/model/modelId", value: "partial-model" },
      { op: "remove", path: "/view/absent" },
    ];
    const later = [{ op: "replace", path: "/contextTokens", value: 1280 }];
    await stream.write(
      `event: patch\ndata: ${JSON.stringify(failed)}\n\nevent: patch\ndata: ${JSON.stringify(later)}\n\n`,
    );
    await until(() => client.screen().includes("transcript patch failed"), "the patch failure");
    await until(() => stream.aborted, "the failed watch closing");
    expect(client.screen()).not.toContain("partial-model");
    expect(client.screen()).toContain("0.0%/128k");
    expect(modelShown(client.screen(), "flash")).toBe(true);
  });

  test("a patch before the reconnect's snapshot is a stream failure", async () => {
    const [first] = connections;
    await send(first, "snapshot", fixture.snapshot());
    await until(() => client.screen().includes("empty transcript"), "the baseline");
    await first.close();
    await until(() => connections.length === 2, "the reconnect");

    const [, second] = connections;
    await send(second, "patch", [{ op: "replace", path: "/contextTokens", value: 1280 }]);
    await until(
      () => client.screen().includes("received before a snapshot"),
      "the missing baseline error",
    );
    expect(client.screen()).toContain("0.0%/128k");
    await until(() => second.aborted, "the failed watch closing");
  });

  test("an old host's unnamed stream is unsupported", async () => {
    const [stream] = connections;
    await send(stream, undefined, fixture.snapshot());
    await until(
      () => client.screen().includes("unsupported transcript stream"),
      "the upgrade notice",
    );
    expect(client.screen()).toContain("update the host");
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
    const fixture = new Fixture({ roles: { root: stored([flash], flash) } });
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
      expect(fixture.roles.root).toEqual({ scope: [flash], default: flash });
      expect(fixture.requestsTo("POST", "/api/models/roles/default")).toEqual([]);
      expect(fixture.requestsTo("POST", "/api/models/roles/scope")).toEqual([]);
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a current model outside the role shortlist is still available to choose", async () => {
    const fixture = new Fixture({
      roles: { root: stored([flash], flash) },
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
      expect(fixture.roles.root).toEqual({ scope: [flash], default: flash });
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

  test("Ctrl+P cycles the role's live shortlist without changing the current model or default", async () => {
    const fixture = new Fixture({ roles: { root: stored([flash, chat], flash) } });
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await openTranscript(terminal, screen);

      await press(terminal, "/scoped-models");
      await press(terminal, "\r");
      await until(() => screen().includes("[main]"), "the scope editor");
      await press(terminal, "\r"); // remove flash
      await press(terminal, "\x1b[B"); // plain
      await press(terminal, "\r");
      await press(terminal, "\x13");
      await until(
        () => fixture.requestsTo("POST", "/api/models/roles/scope").length === 1,
        "the live scope save",
      );
      expect(parsed(fixture.requestsTo("POST", "/api/models/roles/scope")[0])).toEqual({
        role: "root",
        scope: [chat, plain],
      });
      expect(fixture.conversation().model).toEqual(flash);
      expect(fixture.roles.root?.default).toEqual(flash);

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
      expect(fixture.roles.root?.default).toEqual(flash);
      expect(fixture.requestsTo("POST", "/api/models/roles/default")).toEqual([]);
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a fresh /model chooses from the catalog without defaults and leaves settings untouched", async () => {
    const fixture = new Fixture({ roles: {} });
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
      expect(fixture.roles).toEqual({});
      expect(fixture.requestsTo("POST", "/api/models/roles/default")).toEqual([]);
      expect(fixture.requestsTo("POST", "/api/models/roles/scope")).toEqual([]);

      await until(() => screen().includes("new trajectory · type to start"), "the launch cwd");
      await press(terminal, "next run");
      await press(terminal, "\r");
      await until(() => fixture.requestsTo("POST", "/api/run").length === 1, "the fresh run");
      expect(parsed(fixture.requestsTo("POST", "/api/run")[0])).toEqual({
        prompt: "next run",
        cwd: project,
        model: chat,
      });
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("thinking changes update a fresh composer's footer before and after choosing a model", async () => {
    const fixture = new Fixture();
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await until(() => modelShown(screen(), "flash • high"), "the initial configuration");
      await press(terminal, "/thinking");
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
      await press(terminal, "/thinking");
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
      expect(fixture.requestsTo("POST", "/api/run")).toEqual([]);

      await press(terminal, "hello");
      await press(terminal, "\r");
      await until(
        () => modelShown(screen(), "chat • low"),
        "the same configuration after starting",
      );
      await until(() => screen().includes("○"), "the new transcript");
      expect(fixture.conversation(2).thinkingLevel).toBe("low");
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a non-reasoning model shows thinking off before the first message", async () => {
    const fixture = new Fixture({ roles: roles([plain], plain) });
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await until(() => modelShown(screen(), "plain • thinking off"), "the non-reasoning default");
      await press(terminal, "hello");
      await press(terminal, "\r");
      await until(() => screen().includes("○"), "the new transcript");
      expect(modelShown(screen(), "plain • thinking off")).toBe(true);
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a fresh composer cycles the main role's live shortlist from no current model", async () => {
    const fixture = new Fixture({ roles: { root: stored([chat, plain]) } });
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
      expect(fixture.roles.root?.default).toBeUndefined();
      expect(fixture.requestsTo("POST", "/api/models/roles/default")).toEqual([]);
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a fresh cycle refuses an unavailable next model without changing its pending choice", async () => {
    const retired = { provider: "retired", modelId: "gone" };
    const fixture = new Fixture({ roles: { root: stored([flash, retired, chat]) } });
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      // The unavailable model is in the shortlist but not next: entering at flash is fine.
      await press(terminal, "\x10");
      await until(() => fixture.requestsTo("GET", "/api/models").length === 2, "the first cycle");
      await until(() => modelShown(screen(), "flash"), "the available first model");

      // Stepping onto it fails, and the pending model stays where it was.
      await press(terminal, "\x10");
      await until(() => fixture.requestsTo("GET", "/api/models").length === 3, "the refused cycle");
      await until(
        () => screen().includes("model retired/gone is not available"),
        "the unavailable next model's refusal",
      );
      expect(modelShown(screen(), "flash")).toBe(true);
      expect(modelShown(screen(), "chat")).toBe(false);

      // The unavailable entry stays inert: stepping the other way reaches the next available model.
      await press(terminal, "\x1b[112;6u");
      await until(
        () => fixture.requestsTo("GET", "/api/models").length === 4,
        "the available step",
      );
      await until(() => modelShown(screen(), "chat"), "the available neighbour");
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a one-model shortlist cycles to itself and runs that model", async () => {
    const fixture = new Fixture({ roles: { root: stored([flash], flash) } });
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
      await until(() => fixture.requestsTo("POST", "/api/run").length === 1, "the one-model run");
      expect(parsed(fixture.requestsTo("POST", "/api/run")[0])).toMatchObject({
        prompt: "solo",
        model: flash,
      });
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a pending model survives the launch directory's slower answer", async () => {
    const fixture = new Fixture();
    fixture.cwdDelay = 200;
    await fixture.start();
    const terminal = new FakeTerminal();
    const tui = new TuiMainScreen(terminal);
    const session = await open(fixture.base, tui);
    const screen = (): string =>
      tui
        .render(100)
        .map((line) => stripTerminalSequences(line))
        .join("\n");
    try {
      await until(() => screen().includes("/new <path>"), "the unresolved composer");
      await press(terminal, "/model");
      await press(terminal, "\r");
      await until(() => screen().includes("current deepseek/flash"), "the model picker");
      await press(terminal, "\x1b[B");
      await press(terminal, "\r");
      await until(() => screen().includes("new trajectory · type to start"), "the launch cwd");
      expect(modelShown(screen(), "chat")).toBe(true);

      await press(terminal, "still chat");
      await press(terminal, "\r");
      await until(() => fixture.requestsTo("POST", "/api/run").length === 1, "the pending run");
      expect(parsed(fixture.requestsTo("POST", "/api/run")[0])).toMatchObject({
        prompt: "still chat",
        cwd: project,
        model: chat,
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
      expect(fixture.roles.root?.default).toEqual(flash);
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a failed Enter keeps the transcript's model, the role default, and the picker", async () => {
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
      expect(fixture.roles.root?.default).toEqual(flash);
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
    const fixture = new Fixture({ roles: { root: stored([], chat) } });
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

  test("a worker's /model opens on worker and saves its default without switching its model", async () => {
    const fixture = new Fixture();
    fixture.conversations.set(2, {
      id: 2,
      role: "worker",
      model: { ...flash },
      thinkingLevel: "high",
      cwd: "/key/repo",
    });
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await press(terminal, "\x0c");
      await until(() => screen().includes("conversation 2"), "the worker in the list");
      await press(terminal, "\x1b[B");
      await press(terminal, "\r");
      await until(() => screen().includes("empty transcript"), "the worker transcript");
      await press(terminal, "/model");
      await press(terminal, "\r");
      await until(() => screen().includes("[worker]"), "the worker's model picker");
      await press(terminal, "\x1b[B");
      await press(terminal, "\x13");
      await until(() => screen().includes("default deepseek/chat"), "the saved worker default");
      expect(fixture.roles.worker?.default).toEqual(chat);
      expect(fixture.roles.root?.default).toEqual(flash);
      expect(fixture.conversation(2).model).toEqual(flash);
      expect(screen()).toContain("current deepseek/flash");
      expect(fixture.requestsTo("POST", "/api/conversations/2/model")).toEqual([]);
      await press(terminal, "\x1b");
      await until(() => modelShown(screen(), "flash • high"), "the unchanged active model");
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a refused default save keeps the picker, saved default, and active model unchanged", async () => {
    const fixture = new Fixture();
    fixture.rejectRoleSave = true;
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
      expect(fixture.roles.root?.default).toEqual(flash);
      await press(terminal, "\x1b");
      await until(() => modelShown(screen(), "flash"), "the unchanged composer model");
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("/model saves all three defaults independently, with no active model or shortlists touched", async () => {
    const fixture = new Fixture({ roles: {} });
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await press(terminal, "/model");
      await press(terminal, "\r");
      await until(() => screen().includes("[main]"), "the model picker");
      expect(screen()).toContain("default (unset)");
      expect(screen()).toContain("ctrl+s saves default");

      await press(terminal, "\x13");
      await until(
        () => fixture.requestsTo("POST", "/api/models/roles/default").length === 1,
        "the main default",
      );
      expect(body(fixture.requestsTo("POST", "/api/models/roles/default")[0])).toEqual({
        role: "root",
        provider: "deepseek",
        modelId: "flash",
      });
      await until(() => screen().includes("default deepseek/flash"), "the saved main default");

      await press(terminal, "\t");
      await until(() => screen().includes("[worker]"), "the worker tab");
      expect(screen()).toContain("default (unset)");
      await press(terminal, "\x1b[B");
      await press(terminal, "\x13");
      await until(
        () => fixture.requestsTo("POST", "/api/models/roles/default").length === 2,
        "the worker default",
      );
      expect(body(fixture.requestsTo("POST", "/api/models/roles/default").at(-1))).toEqual({
        role: "worker",
        provider: "deepseek",
        modelId: "chat",
      });

      await press(terminal, "\t");
      await until(() => screen().includes("[researcher]"), "the researcher tab");
      await press(terminal, "\x1b[B");
      await press(terminal, "\x1b[B");
      await press(terminal, "\x13");
      await until(
        () => fixture.requestsTo("POST", "/api/models/roles/default").length === 3,
        "the researcher default",
      );
      expect(body(fixture.requestsTo("POST", "/api/models/roles/default").at(-1))).toEqual({
        role: "researcher",
        provider: "deepseek",
        modelId: "plain",
      });
      expect(fixture.roles).toEqual({
        root: { scope: [], default: flash },
        worker: { scope: [], default: chat },
        researcher: { scope: [], default: plain },
      });
      expect(screen()).toContain("current (unset)");
      expect(fixture.requestsTo("POST", "/api/conversations/1/model")).toEqual([]);
      expect(fixture.requestsTo("POST", "/api/models/roles/scope")).toEqual([]);
      await press(terminal, "\x1b");
      await until(() => modelShown(screen(), "flash"), "the new main default in the footer");
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("scoped-models saves all three shortlists independently, with no defaults required", async () => {
    const fixture = new Fixture({ roles: {} });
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
        () => fixture.requestsTo("POST", "/api/models/roles/scope").length === 1,
        "the main shortlist",
      );
      expect(body(fixture.requestsTo("POST", "/api/models/roles/scope")[0])).toEqual({
        role: "root",
        scope: [chat],
      });

      await press(terminal, "\t");
      await until(() => screen().includes("[worker]"), "the worker tab");
      expect(screen()).toContain("default (unset)");
      await press(terminal, "\x01");
      await press(terminal, "\x13");
      await until(
        () => fixture.requestsTo("POST", "/api/models/roles/scope").length === 2,
        "the worker shortlist",
      );
      expect(body(fixture.requestsTo("POST", "/api/models/roles/scope").at(-1))).toEqual({
        role: "worker",
        scope: [flash, chat, plain],
      });

      await press(terminal, "\t");
      await until(() => screen().includes("[researcher]"), "the researcher tab");
      await press(terminal, "\x18");
      await press(terminal, "\x13");
      await until(
        () => fixture.requestsTo("POST", "/api/models/roles/scope").length === 3,
        "the empty researcher shortlist",
      );
      expect(body(fixture.requestsTo("POST", "/api/models/roles/scope").at(-1))).toEqual({
        role: "researcher",
        scope: [],
      });
      expect(fixture.roles).toEqual({
        root: { scope: [chat] },
        worker: { scope: [flash, chat, plain] },
        researcher: { scope: [] },
      });
      expect(fixture.requestsTo("POST", "/api/models/roles/default")).toEqual([]);
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("settings open on main from a transcript even when no role is configured", async () => {
    const fixture = new Fixture({ roles: {} });
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await openTranscript(terminal, screen);
      await press(terminal, "/model");
      await press(terminal, "\r");
      await until(() => screen().includes("[main]"), "the unconfigured model picker");
      expect(screen()).toContain("default (unset)");
      expect(screen()).not.toContain("no model for role");

      await press(terminal, "\x1b");
      await until(() => screen().includes("empty transcript"), "the transcript again");
      await press(terminal, "/scoped-models");
      await press(terminal, "\r");
      await until(() => screen().includes("[main]"), "the unconfigured scope editor");
      expect(screen()).toContain("0 scoped");
      expect(screen()).not.toContain("no model for role");
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a late default save cannot overwrite a replacement view", async () => {
    const fixture = new Fixture({ roles: {} });
    fixture.roleSaveDelay = 300;
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await press(terminal, "/model");
      await press(terminal, "\r");
      await until(() => screen().includes("[main]"), "the model picker");
      await press(terminal, "\x13");
      await until(
        () => fixture.requestsTo("POST", "/api/models/roles/default").length === 1,
        "the pending default save",
      );

      await press(terminal, "\x1b");
      await press(terminal, "/new /key/other");
      await press(terminal, "\r");
      await until(() => screen().includes("/key/other"), "the replacement composer");
      await until(() => fixture.roles.root?.default !== undefined, "the delayed default");
      await sleep(20);

      expect(screen()).toContain("/key/other");
      expect(screen()).not.toContain("default deepseek/flash");
    } finally {
      session.close();
      await fixture.close();
    }
  });
});
