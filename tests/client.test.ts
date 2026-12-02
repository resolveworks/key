import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ModelRef, TranscriptView } from "@earendil-works/pi-durable";
import {
  stripTerminalSequences,
  type Terminal,
  TUI_KEYBINDINGS,
  TuiMainScreen,
} from "@earendil-works/pi-tui";
import { type ServerType, serve } from "@hono/node-server";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { cycle, freshCwd, inheritCwd, keybinds, open, rows, stepList } from "../src/client.ts";
import { dot } from "../src/footer.ts";
import type { Summary } from "../src/host.ts";
import { type ModelInfo, modelKey, nextInScope } from "../src/models.ts";
import { style } from "../src/theme.ts";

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
  { provider: "deepseek", id: "flash", name: "Flash", contextWindow: 128_000 },
  { provider: "deepseek", id: "chat", name: "Chat", contextWindow: 64_000 },
  { provider: "deepseek", id: "plain", name: "Plain", contextWindow: 32_000 },
];

type StoredRole = { scope: ModelRef[]; default: ModelRef };
type StoredRoles = {
  root?: StoredRole;
  worker?: StoredRole;
  researcher?: StoredRole;
};

const roles = (scope: readonly ModelRef[] = [flash, chat, plain], start = flash): StoredRoles => ({
  root: { scope: scope.map((ref) => ({ ...ref })), default: { ...start } },
  worker: { scope: [{ ...flash }], default: { ...flash } },
  researcher: { scope: [{ ...flash }], default: { ...flash } },
});

type Conversation = {
  readonly id: number;
  readonly role: "root";
  model: ModelRef;
  scope: readonly ModelRef[];
  readonly cwd: string;
};

type Logged = { readonly method: string; readonly path: string; readonly body: string };

/** The client's host, faked at the HTTP surface: the model domain it reads and the endpoints it
 * writes, plus one summary and one transcript to open. */
class Fixture {
  readonly app = new Hono();
  readonly requests: Logged[] = [];
  readonly conversations = new Map<number, Conversation>();
  roles: StoredRoles;
  modelDelay = 0;
  cwdDelay = 0;
  conversationSaveDelay = 0;
  roleSaveDelay = 0;
  rejectConversationSave = false;
  rejectRoleSave = false;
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
      role: "root",
      model: options.conversation?.model ?? { ...flash },
      scope: options.conversation?.scope ?? [flash, chat, plain],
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

  #record(method: string, path: string, body: string): void {
    this.requests.push({ method, path, body });
  }

  #broadcast(id: number): void {
    for (const listener of this.#watchers.get(id) ?? []) listener();
  }

  #view(id: number): TranscriptView {
    const conversation = this.conversation(id);
    return {
      conversation: { id } as TranscriptView["conversation"],
      entries: [],
      items: [],
      docs: {
        "pi.agent": {
          cwd: conversation.cwd,
          model: { ...conversation.model },
          thinkingLevel: "high",
        },
      },
    } as unknown as TranscriptView;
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
      role: "root",
      cwd: conversation.cwd,
      depth: 0,
      streaming: false,
      attention: false,
    }));
  }

  #routes(): void {
    this.app.use("*", async (c, next) => {
      const body = c.req.method === "GET" ? undefined : await c.req.raw.clone().text();
      this.#record(c.req.method, c.req.path, body ?? "");
      await next();
    });

    this.app.post("/api/cwd", async (c) => {
      const body = await c.req.json<{ readonly path: string; readonly cwd?: string }>();
      if (this.cwdDelay > 0) await sleep(this.cwdDelay);
      return c.json({ cwd: body.path });
    });

    this.app.get("/api/models", async (c) => {
      if (this.modelDelay > 0) await sleep(this.modelDelay);
      return c.json({ roles: this.roles, models: catalog });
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

    this.app.get("/api/conversations/:id", (c) => {
      const id = Number(c.req.param("id"));
      return streamSSE(c, async (stream) => {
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
            await stream.writeSSE({
              data: JSON.stringify({
                view: this.#view(id),
                stats: this.#stats(id),
                contextTokens: 0,
              }),
            });
          }
          await stream.sleep(20);
        }
      });
    });

    this.app.get("/api/conversations/:id/models", (c) => {
      const id = Number(c.req.param("id"));
      const conversation = this.conversation(id);
      return c.json({
        role: conversation.role,
        model: conversation.model,
        scope: conversation.scope,
      });
    });

    this.app.post("/api/conversations/:id/model", async (c) => {
      const id = Number(c.req.param("id"));
      const body = await c.req.json<{
        readonly provider: string;
        readonly modelId: string;
        readonly saveDefault?: boolean;
      }>();
      if (this.conversationSaveDelay > 0) await sleep(this.conversationSaveDelay);
      if (this.rejectConversationSave && body.saveDefault === true)
        return c.text("Error: save refused", 500);
      const conversation = this.conversation(id);
      const chosen = { provider: body.provider, modelId: body.modelId };
      if (body.saveDefault === true) {
        const saved = this.roles[conversation.role];
        if (saved === undefined) return c.text("Error: no role model", 500);
        if (!saved.scope.some((ref) => modelKey(ref) === modelKey(chosen)))
          return c.text(
            `Error: ${chosen.provider}/${chosen.modelId} is not in the model scope`,
            500,
          );
        saved.default = { ...chosen };
      }
      conversation.model = { ...chosen };
      this.#broadcast(id);
      return c.json({ model: conversation.model, thinkingLevel: "high" });
    });

    this.app.post("/api/conversations/:id/model/cycle", async (c) => {
      const id = Number(c.req.param("id"));
      const body = await c.req.json<{ readonly direction: "forward" | "backward" }>();
      const conversation = this.conversation(id);
      conversation.model = {
        ...nextInScope(conversation.scope, conversation.model, body.direction),
      };
      this.#broadcast(id);
      return c.json({ model: conversation.model, thinkingLevel: "high" });
    });

    this.app.post("/api/conversations/:id/scope", async (c) => {
      const id = Number(c.req.param("id"));
      const body = await c.req.json<{ readonly scope: readonly ModelRef[] }>();
      const conversation = this.conversation(id);
      if (!body.scope.some((ref) => modelKey(ref) === modelKey(conversation.model)))
        return c.text(
          `Error: ${conversation.model.provider}/${conversation.model.modelId} is not in the model scope`,
          500,
        );
      conversation.scope = body.scope.map((ref) => ({ ...ref }));
      this.#broadcast(id);
      return c.json({ scope: conversation.scope });
    });

    this.app.post("/api/models/roles", async (c) => {
      const body = await c.req.json<{
        readonly role: "root" | "worker" | "researcher";
        readonly scope: readonly ModelRef[];
        readonly default: ModelRef;
      }>();
      if (this.roleSaveDelay > 0) await sleep(this.roleSaveDelay);
      if (this.rejectRoleSave) return c.text("Error: save refused", 500);
      this.roles[body.role] = {
        scope: body.scope.map((ref) => ({ ...ref })),
        default: { ...body.default },
      };
      return c.body(null, 202);
    });

    this.app.post("/api/models/roles/default", async (c) => {
      const body = await c.req.json<{
        readonly role: "root";
        readonly provider: string;
        readonly modelId: string;
      }>();
      if (this.roleSaveDelay > 0) await sleep(this.roleSaveDelay);
      if (this.rejectRoleSave) return c.text("Error: save refused", 500);
      const saved = this.roles[body.role];
      if (saved === undefined) return c.text("Error: no role model", 500);
      saved.default = { provider: body.provider, modelId: body.modelId };
      return c.body(null, 202);
    });

    this.app.post("/api/run", async (c) => {
      const body = await c.req.json<{
        readonly prompt: string;
        readonly cwd: string;
        readonly model?: ModelRef;
        readonly scope?: readonly ModelRef[];
      }>();
      const id = this.#nextId++;
      const root = this.roles.root;
      if (root === undefined) return c.text("Error: no model for role root", 500);
      this.conversations.set(id, {
        id,
        role: "root",
        model: body.model === undefined ? { ...root.default } : { ...body.model },
        scope: body.scope === undefined ? root.scope.map((ref) => ({ ...ref })) : body.scope,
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

const openTranscript = async (terminal: FakeTerminal, screen: () => string): Promise<void> => {
  await press(terminal, "\x0c");
  await until(() => screen().includes("conversation 1"), "the list");
  await press(terminal, "\r");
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

  test("a transcript's /model switches on Enter and saves its role default on Ctrl+S", async () => {
    const fixture = new Fixture();
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await openTranscript(terminal, screen);

      await press(terminal, "/model");
      await press(terminal, "\r");
      await until(
        () => fixture.requestsTo("GET", "/api/conversations/1/models").length === 1,
        "the transcript's model scope",
      );
      await until(() => screen().includes("role main"), "the model picker");
      // The scope's own order, the conversation as current, and its role default.
      expect(
        screen()
          .split("\n")
          .map((line) => line.trimStart())
          .filter((line) => /^(→ )?deepseek\/(flash|chat|plain)/.test(line)),
      ).toEqual(["→ deepseek/flash (Flash)", "deepseek/chat (Chat)", "deepseek/plain (Plain)"]);
      expect(screen()).toContain("current deepseek/flash");
      expect(screen()).toContain("default deepseek/flash");

      await press(terminal, "\x1b[B");
      await press(terminal, "\r");
      await until(() => fixture.conversation().model.modelId === "chat", "the Enter switch");
      expect(parsed(fixture.requestsTo("POST", "/api/conversations/1/model").at(-1))).toEqual({
        provider: "deepseek",
        modelId: "chat",
        saveDefault: false,
      });
      expect(fixture.roles.root?.default).toEqual(flash);

      await press(terminal, "/model");
      await press(terminal, "\r");
      await until(
        () => fixture.requestsTo("GET", "/api/conversations/1/models").length === 2,
        "the picker again",
      );
      await press(terminal, "\x1b[B");
      await press(terminal, "\x13");
      await until(() => fixture.conversation().model.modelId === "plain", "the saved switch");
      expect(parsed(fixture.requestsTo("POST", "/api/conversations/1/model").at(-1))).toEqual({
        provider: "deepseek",
        modelId: "plain",
        saveDefault: true,
      });
      expect(fixture.roles.root?.default).toEqual(plain);

      // Ctrl+S saves through the conversation endpoint, not the old defaults command.
      expect(fixture.requestsTo("POST", "/api/models/roles/default")).toEqual([]);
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
      await until(() => screen().includes("model deepseek/plain"), "the cycle notice");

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

  test("a fresh composer's model choice stays pending, cycles the root scope, and shapes the next run", async () => {
    const fixture = new Fixture();
    fixture.modelDelay = 20;
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await press(terminal, "/model");
      await press(terminal, "\r");
      await until(
        () => fixture.requestsTo("GET", "/api/models").length === 1,
        "the root role's scope",
      );
      await until(() => screen().includes("role main"), "the fresh model picker");
      expect(screen()).toContain("current deepseek/flash");
      expect(screen()).toContain("default deepseek/flash");

      await press(terminal, "\x1b[B");
      await press(terminal, "\r");
      await until(
        () =>
          fixture.requestsTo("GET", "/api/models").length === 1 &&
          screen().includes("deepseek/chat"),
        "the pending model",
      );
      expect(fixture.requestsTo("POST", "/api/models/roles/default")).toEqual([]);
      expect(fixture.requestsTo("POST", "/api/conversations/1/model")).toEqual([]);

      // Two presses before either catalogue read answers: both compose off the pending model.
      terminal.send("\x10");
      terminal.send("\x10");
      await until(() => fixture.requestsTo("GET", "/api/models").length === 3, "both fresh cycles");
      await until(() => screen().includes("deepseek/flash"), "the composed cycle");
      expect(screen()).not.toContain("model deepseek/plain");
      expect(screen()).toContain("deepseek/flash");

      await press(terminal, "\x1b[112;6u");
      await until(
        () =>
          fixture.requestsTo("GET", "/api/models").length === 4 &&
          screen().includes("deepseek/plain"),
        "the backward fresh cycle",
      );
      expect(fixture.requestsTo("POST", "/api/models/roles/default")).toEqual([]);

      await press(terminal, "next run");
      await press(terminal, "\r");
      await until(() => fixture.requestsTo("POST", "/api/run").length === 1, "the fresh run");
      expect(parsed(fixture.requestsTo("POST", "/api/run")[0])).toEqual({
        prompt: "next run",
        cwd: project,
        model: plain,
      });
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a fresh composer's Ctrl+S saves the root default before it sets the pending model", async () => {
    const fixture = new Fixture();
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await press(terminal, "/model");
      await press(terminal, "\r");
      await until(() => screen().includes("role main"), "the fresh model picker");
      await press(terminal, "\x1b[B");
      await press(terminal, "\x13");
      await until(
        () => fixture.requestsTo("POST", "/api/models/roles/default").length === 1,
        "the saved root default",
      );
      expect(parsed(fixture.requestsTo("POST", "/api/models/roles/default")[0])).toEqual({
        role: "root",
        provider: "deepseek",
        modelId: "chat",
      });
      expect(fixture.roles.root?.default).toEqual(chat);
      await until(() => screen().includes("deepseek/chat"), "the pending model after saving");
      expect(fixture.requestsTo("POST", "/api/conversations/1/model")).toEqual([]);
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("an unavailable scoped model fails the picker instead of disappearing from the scope", async () => {
    const retired: ModelRef = { provider: "retired", modelId: "gone" };
    const fixture = new Fixture({ conversation: { scope: [flash, retired] } });
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await openTranscript(terminal, screen);
      await press(terminal, "/model");
      await press(terminal, "\r");
      await until(
        () => screen().includes("model retired/gone is not available"),
        "the unavailable model's failure",
      );
      expect(screen()).not.toContain("no matching models");
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a one-model scope cycles to itself and runs that model", async () => {
    const fixture = new Fixture({ roles: roles([flash], flash) });
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await press(terminal, "\x10");
      await until(
        () => fixture.requestsTo("GET", "/api/models").length === 1,
        "the one-model cycle",
      );
      await until(() => screen().includes("model deepseek/flash"), "the same model's notice");
      expect(screen()).toContain("deepseek/flash");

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
      await until(() => screen().includes("role main"), "the model picker");
      await press(terminal, "\x1b[B");
      await press(terminal, "\r");
      await until(() => screen().includes("deepseek/chat"), "the pending model");
      await until(() => screen().includes("new trajectory · type to start"), "the launch cwd");
      expect(screen()).toContain("deepseek/chat");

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

  test("a fresh composer with no root role refuses /model by naming the command that sets one", async () => {
    const fixture = new Fixture({ roles: {} });
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await press(terminal, "/model");
      await press(terminal, "\r");
      await until(
        () => screen().includes("no model for role root: set one with /model-defaults"),
        "the missing root role's error",
      );
      expect(fixture.requestsTo("GET", "/api/models").length).toBeGreaterThan(0);
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a late fresh Ctrl+S cannot overwrite a replacement composer or move the view", async () => {
    const fixture = new Fixture();
    fixture.roleSaveDelay = 300;
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await press(terminal, "/model");
      await press(terminal, "\r");
      await until(() => screen().includes("role main"), "the model picker");
      await press(terminal, "\x1b[B");
      await press(terminal, "\x13");
      await until(
        () => fixture.requestsTo("POST", "/api/models/roles/default").length === 1,
        "the pending save",
      );

      await press(terminal, "\x1b");
      await press(terminal, "/new /key/other");
      await press(terminal, "\r");
      await until(() => screen().includes("/key/other"), "the replacement composer");
      await until(() => fixture.roles.root?.default.modelId === "chat", "the delayed save");
      await sleep(20);

      expect(screen()).toContain("/key/other");
      expect(screen()).not.toContain("deepseek/chat");

      await press(terminal, "after");
      await press(terminal, "\r");
      await until(() => fixture.requestsTo("POST", "/api/run").length === 1, "the replacement run");
      expect(parsed(fixture.requestsTo("POST", "/api/run")[0])).toEqual({
        prompt: "after",
        cwd: "/key/other",
      });
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a late transcript Ctrl+S does not navigate back after its picker is canceled", async () => {
    const fixture = new Fixture();
    fixture.conversationSaveDelay = 300;
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await openTranscript(terminal, screen);
      await press(terminal, "/model");
      await press(terminal, "\r");
      await until(() => screen().includes("role main"), "the model picker");
      await press(terminal, "\x1b[B");
      await press(terminal, "\x13");
      await until(
        () => fixture.requestsTo("POST", "/api/conversations/1/model").length === 1,
        "the pending save",
      );

      await press(terminal, "\x1b");
      await press(terminal, "\x0c");
      await until(() => screen().includes("conversation 1"), "the list");
      await until(() => fixture.conversation().model.modelId === "chat", "the delayed switch");
      await sleep(20);

      expect(screen()).toContain("conversation 1");
      expect(screen()).not.toContain("empty transcript");
      expect(fixture.roles.root?.default).toEqual(chat);
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a failed Ctrl+S keeps the transcript's model, the role default, and the picker", async () => {
    const fixture = new Fixture();
    fixture.rejectConversationSave = true;
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await openTranscript(terminal, screen);
      await press(terminal, "/model");
      await press(terminal, "\r");
      await until(() => screen().includes("role main"), "the model picker");
      await press(terminal, "\x1b[B");
      await press(terminal, "\x13");
      await until(
        () => fixture.requestsTo("POST", "/api/conversations/1/model").length === 1,
        "the refused save",
      );
      await until(() => screen().includes("Error: save refused"), "the failure notice");

      expect(fixture.conversation().model).toEqual(flash);
      expect(fixture.roles.root?.default).toEqual(flash);
      expect(screen()).toContain("enter switches");
    } finally {
      session.close();
      await fixture.close();
    }
  });
});

describe("scope editor", () => {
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

  test("model-defaults bootstraps every missing role independently and refuses a missing default", async () => {
    const fixture = new Fixture({ roles: {} });
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await press(terminal, "/model-defaults");
      await press(terminal, "\r");
      await until(() => screen().includes("[main]"), "the role editor");
      expect(screen()).toContain("default (unset)");
      expect(screen()).toContain("0 scoped");
      expect(screen()).not.toContain("[next conversation]");

      // A role with no chosen default is not repaired to its first scope member.
      await press(terminal, "\x13");
      await until(
        () => screen().includes("main has no default: choose a default with Ctrl+D"),
        "the missing default's refusal",
      );
      expect(fixture.requestsTo("POST", "/api/models/roles")).toEqual([]);

      await press(terminal, "\x04");
      await press(terminal, "\x13");
      await until(
        () => fixture.requestsTo("POST", "/api/models/roles").length === 1,
        "the main save",
      );
      expect(body(fixture.requestsTo("POST", "/api/models/roles").at(-1))).toEqual({
        role: "root",
        scope: [flash],
        default: flash,
      });
      await until(() => screen().includes("default deepseek/flash"), "the saved main default");

      await press(terminal, "\t");
      await until(() => screen().includes("[worker]"), "the worker tab");
      expect(screen()).toContain("default (unset)");
      await press(terminal, "\x1b[B");
      await press(terminal, "\x04");
      await press(terminal, "\x13");
      await until(
        () => fixture.requestsTo("POST", "/api/models/roles").length === 2,
        "the worker save",
      );
      expect(body(fixture.requestsTo("POST", "/api/models/roles").at(-1))).toEqual({
        role: "worker",
        scope: [chat],
        default: chat,
      });
      expect(fixture.roles.root).toEqual({ scope: [flash], default: flash });

      await press(terminal, "\t");
      await until(() => screen().includes("[researcher]"), "the researcher tab");
      await press(terminal, "\x1b[B");
      await press(terminal, "\x04");
      await press(terminal, "\x13");
      await until(
        () => fixture.requestsTo("POST", "/api/models/roles").length === 3,
        "the researcher save",
      );
      expect(body(fixture.requestsTo("POST", "/api/models/roles").at(-1))).toEqual({
        role: "researcher",
        scope: [plain],
        default: plain,
      });
      expect(fixture.roles).toEqual({
        root: { scope: [flash], default: flash },
        worker: { scope: [chat], default: chat },
        researcher: { scope: [plain], default: plain },
      });
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("scoped-models saves the conversation's scope without touching its role and stays open", async () => {
    const fixture = new Fixture();
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await openTranscript(terminal, screen);
      await press(terminal, "/scoped-models");
      await press(terminal, "\r");
      await until(() => screen().includes("[this conversation]"), "the conversation scope");
      expect(screen()).toContain("main  worker  researcher");
      expect(screen()).toContain("current deepseek/flash");

      await press(terminal, "\x1b[B");
      await press(terminal, "\x1b[B");
      await press(terminal, "\r");
      await until(() => screen().includes("[ ] plain (Plain)"), "the staged removal");
      await press(terminal, "\x13");
      await until(
        () => fixture.requestsTo("POST", "/api/conversations/1/scope").length === 1,
        "the conversation scope save",
      );
      expect(body(fixture.requestsTo("POST", "/api/conversations/1/scope")[0])).toEqual({
        scope: [flash, chat],
      });
      await until(() => fixture.conversation().scope.length === 2, "the stored conversation scope");
      expect(fixture.conversation().scope).toEqual([flash, chat]);
      expect(fixture.roles.root?.scope).toEqual([flash, chat, plain]);
      expect(fixture.requestsTo("POST", "/api/models/roles")).toEqual([]);
      expect(fixture.requestsTo("POST", "/api/models/roles/default")).toEqual([]);
      await until(() => screen().includes("2 scoped"), "the saved scope still open");
      expect(screen()).toContain("[this conversation]");
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("scoped-models refuses removing the current model and leaves the draft editable", async () => {
    const fixture = new Fixture();
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await openTranscript(terminal, screen);
      await press(terminal, "/scoped-models");
      await press(terminal, "\r");
      await until(() => screen().includes("[this conversation]"), "the conversation scope");
      await press(terminal, "\r");
      await until(
        () => screen().includes("[ ] flash (Flash) [deepseek] (current)"),
        "the staged current removal",
      );
      await press(terminal, "\x13");
      await until(
        () => screen().includes("deepseek/flash is not in the model scope"),
        "the current removal's refusal",
      );
      expect(fixture.conversation().scope).toEqual([flash, chat, plain]);
      expect(screen()).toContain("[this conversation]");
      expect(screen()).toContain("[ ] flash (Flash) [deepseek] (current)");
      expect(fixture.requestsTo("POST", "/api/models/roles")).toEqual([]);
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a fresh scope edit refuses to remove its pending model and leaves the composer alone", async () => {
    const fixture = new Fixture();
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await press(terminal, "/model");
      await press(terminal, "\r");
      await until(() => screen().includes("role main"), "the model picker");
      await press(terminal, "\x1b[B");
      await press(terminal, "\r");
      await until(() => screen().includes("deepseek/chat"), "the pending model");

      await press(terminal, "/scoped-models");
      await press(terminal, "\r");
      await until(() => screen().includes("[next conversation]"), "the pending scope");
      await press(terminal, "\x1b[B");
      await press(terminal, "\r");
      await press(terminal, "\x13");
      await until(
        () => screen().includes("deepseek/chat is not in the model scope"),
        "the pending model's refusal",
      );
      expect(fixture.requestsTo("POST", "/api/conversations/1/scope")).toEqual([]);
      expect(fixture.requestsTo("POST", "/api/models/roles")).toEqual([]);

      await press(terminal, "\x1b");
      await until(() => screen().includes("new trajectory · type to start"), "the composer again");
      await press(terminal, "still chat");
      await press(terminal, "\r");
      await until(() => fixture.requestsTo("POST", "/api/run").length === 1, "the pending run");
      expect(body(fixture.requestsTo("POST", "/api/run")[0])).toEqual({
        prompt: "still chat",
        cwd: project,
        model: chat,
      });
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("a fresh scope edit applies to the next run with its pending model preserved", async () => {
    const fixture = new Fixture();
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await press(terminal, "/model");
      await press(terminal, "\r");
      await until(() => screen().includes("role main"), "the model picker");
      await press(terminal, "\x1b[B");
      await press(terminal, "\r");
      await until(() => screen().includes("deepseek/chat"), "the pending model");

      await press(terminal, "/scoped-models");
      await press(terminal, "\r");
      await until(() => screen().includes("[next conversation]"), "the pending scope");
      expect(screen()).toContain("current deepseek/chat");

      await press(terminal, "\x1b[B");
      await press(terminal, "\x1b[B");
      await press(terminal, "\r");
      await press(terminal, "\x13");
      await until(
        () => screen().includes("2 scoped") && !screen().includes("unsaved"),
        "the pending scope save",
      );
      expect(fixture.requestsTo("POST", "/api/conversations/1/scope")).toEqual([]);
      expect(fixture.requestsTo("POST", "/api/models/roles")).toEqual([]);
      expect(fixture.roles.root?.scope).toEqual([flash, chat, plain]);

      await press(terminal, "\x1b");
      await until(() => screen().includes("new trajectory · type to start"), "the composer again");
      expect(screen()).toContain("deepseek/chat");
      await press(terminal, "next run");
      await press(terminal, "\r");
      await until(() => fixture.requestsTo("POST", "/api/run").length === 1, "the scoped run");
      expect(body(fixture.requestsTo("POST", "/api/run")[0])).toEqual({
        prompt: "next run",
        cwd: project,
        model: chat,
        scope: [flash, chat],
      });
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("scoped-models on an unconfigured fresh root points at model-defaults", async () => {
    const fixture = new Fixture({ roles: {} });
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await press(terminal, "/scoped-models");
      await press(terminal, "\r");
      await until(
        () => screen().includes("no model for role root: set one with /model-defaults"),
        "the missing root's refusal",
      );
      expect(screen()).not.toContain("[next conversation]");
    } finally {
      session.close();
      await fixture.close();
    }
  });

  test("model-defaults opens on the transcript's role, while scoped-models opens on the conversation", async () => {
    const fixture = new Fixture();
    await fixture.start();
    const { terminal, session, screen } = await launch(fixture);
    try {
      await openTranscript(terminal, screen);
      await press(terminal, "/model-defaults");
      await press(terminal, "\r");
      await until(() => screen().includes("[main]"), "the role editor on main");
      expect(screen()).toContain("this conversation  [main]");
      expect(screen()).toContain("default deepseek/flash");

      await press(terminal, "\t");
      await until(() => screen().includes("[worker]"), "the worker tab");
      await press(terminal, "\t");
      await until(() => screen().includes("[researcher]"), "the researcher tab");
      await press(terminal, "\t");
      await until(() => screen().includes("[this conversation]"), "the conversation tab");
      expect(screen()).toContain("current deepseek/flash");
      await press(terminal, "\t");
      await until(() => screen().includes("[main]"), "back on main");

      await press(terminal, "\x1b");
      await until(() => screen().includes("empty transcript"), "the transcript again");
      await press(terminal, "/scoped-models");
      await press(terminal, "\r");
      await until(() => screen().includes("[this conversation]"), "the scoped conversation");
      expect(screen()).toContain("current deepseek/flash");
      await press(terminal, "\t");
      await until(() => screen().includes("[main]"), "the role tab from the conversation");
    } finally {
      session.close();
      await fixture.close();
    }
  });
});
