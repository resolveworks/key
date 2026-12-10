// The bwrap argv we build; enforcing it is bwrap's job.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Connection, RemoteExecutionEnv } from "@earendil-works/pi-env";
import { afterEach, describe, expect, test, vi } from "vitest";
import { dataDir } from "../src/config.ts";
import { noAnswer } from "../src/git.ts";
import { RECALL, RECALL_MOUNTS } from "../src/recall.ts";
import { loadSandboxManifest, sandboxCommand, sandboxEnv } from "../src/sandbox.ts";
import { fakeGit, setGitCheckout } from "./git.ts";

// The sandbox probes git synchronously, before there is a connection to ask through, so the fake
// stands in for the child-process seam rather than the asynchronous port. The import is dynamic
// because a mock factory is hoisted above this file's imports.
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFileSync: (await import("./git.ts")).fakeExecFileSync,
}));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, existsSync: vi.fn(fs.existsSync) };
});

const context = BACKGROUND_CONTEXT;
const daemon = "/daemon";
const home = homedir();
const runtimeDirectory = join("/run/user", String(userInfo().uid));
// Where the agent socket lives on the host, so the inherited SSH_AUTH_SOCK names a mounted path.
const sshAgentSocket = join(runtimeDirectory, "ssh-agent.socket");
// The checkouts git answers for; a path outside them is a plain directory.
const repository = "/key/sandbox/repository";
const worktree = "/key/sandbox/worktree";
const detached = "/key/sandbox/detached";
const temporary: string[] = [];

/** The manifest the host reads, with `~` for the loader to expand. */
const declaration = {
  mount: [
    { path: "~/.local/share/pnpm" },
    { path: "~/.cache/pnpm" },
    { path: "~/.local/state/pnpm" },
    { path: "~/.cache/uv" },
    { path: "~/.local/share/uv" },
    { path: "~/.local/bin" },
    { path: "~/.cargo" },
    { path: "~/.gitconfig", readonly: true },
    { path: "~/.ssh/config", readonly: true },
    { path: "~/.ssh/known_hosts", readonly: true },
    { path: "~/.ssh/id_ed25519.pub", readonly: true },
    { path: sshAgentSocket },
    { path: "~/Projects", readonly: true },
    { path: "~/android", readonly: true },
  ],
};

afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  temporary.push(path);
  return path;
}

function writeManifest(value: unknown): string {
  const file = join(temp("key-sandbox-manifest-"), "sandbox.json");
  writeFileSync(file, JSON.stringify(value));
  return file;
}

function loaded(): ReturnType<typeof loadSandboxManifest> {
  return loadSandboxManifest(writeManifest(declaration));
}

function indexOf(command: readonly string[], ...tokens: string[]): number {
  outer: for (let index = 0; index <= command.length - tokens.length; index++) {
    for (let offset = 0; offset < tokens.length; offset++) {
      if (command[index + offset] !== tokens[offset]) continue outer;
    }
    return index;
  }
  return -1;
}

/** The writable mounts' destinations, in argv order. */
function binds(command: readonly string[]): string[] {
  return command.flatMap((token, index) => (token === "--bind" ? [command[index + 2]] : []));
}

describe("sandboxCommand", () => {
  test.each([true, false])("masks system SSH drop-ins when present (%s)", (present) => {
    vi.mocked(existsSync).mockReturnValueOnce(present);
    const command = sandboxCommand(
      temp("key-sandbox-ssh-"),
      daemon,
      { mount: [] },
      temp("key-sandbox-tmp-"),
      false,
    );
    const path = "/etc/ssh/ssh_config.d";
    if (present) {
      const root = indexOf(command, "--ro-bind", "/", "/");
      expect(indexOf(command, "--tmpfs", path, "--remount-ro", path)).toBeGreaterThan(root);
    } else {
      expect(command).not.toContain(path);
    }
  });

  test("binds the declared mounts in order around a private home", () => {
    const config = loaded();
    const cwd = temp("key-sandbox-order-");
    const tmp = temp("key-sandbox-tmp-");
    const command = sandboxCommand(cwd, daemon, config, tmp, false);
    const root = indexOf(command, "--ro-bind", "/", "/");
    const proc = indexOf(command, "--proc", "/proc");
    const dev = indexOf(command, "--dev", "/dev");
    const tmpMount = indexOf(command, "--bind", tmp, "/tmp");
    const runtime = indexOf(command, "--tmpfs", runtimeDirectory);
    const privateHome = indexOf(command, "--tmpfs", home);

    expect(root).toBeGreaterThanOrEqual(0);
    expect(proc).toBeGreaterThan(root);
    expect(dev).toBeGreaterThan(proc);
    expect(tmpMount).toBeGreaterThan(dev);
    expect(runtime).toBeGreaterThan(tmpMount);
    expect(privateHome).toBeGreaterThan(runtime);

    let previous = privateHome;
    for (const mount of config.mount) {
      const option = mount.readonly === true ? "--ro-bind" : "--bind";
      const at = indexOf(command, option, mount.path, mount.path);
      expect(at).toBeGreaterThan(previous);
      previous = at;
    }

    const worktree = indexOf(command, "--bind", cwd, cwd);
    expect(worktree).toBeGreaterThan(previous);
    const binary = indexOf(command, "--ro-bind", daemon, daemon);
    expect(binary).toBeGreaterThan(worktree);
    expect(indexOf(command, "--chdir", cwd)).toBeGreaterThan(binary);
    expect(command.slice(-2)).toEqual(["--", daemon]);
  });

  test("keeps the inherited environment: neither cleared nor overridden", () => {
    const command = sandboxCommand(
      temp("key-sandbox-env-"),
      daemon,
      loaded(),
      temp("key-sandbox-tmp-"),
      false,
    );

    expect(command).not.toContain("--clearenv");
    expect(command).not.toContain("--setenv");
  });

  test("mounts the data directory read-only for recall", () => {
    const config = loaded();
    const command = sandboxCommand(
      temp("key-sandbox-data-"),
      daemon,
      config,
      temp("key-sandbox-tmp-"),
      false,
    );
    const data = dataDir();
    const mount = indexOf(command, "--ro-bind", data, data);
    const [first] = config.mount;

    expect(mount).toBeGreaterThan(indexOf(command, "--tmpfs", home));
    // Ahead of the declared mounts, so a manifest can still take the path over.
    expect(mount).toBeLessThan(
      indexOf(command, first.readonly === true ? "--ro-bind" : "--bind", first.path, first.path),
    );
  });

  test("mounts the recall guide and installed record types together inside the private home", () => {
    const command = sandboxCommand(
      temp("key-sandbox-recall-"),
      daemon,
      { mount: [] },
      temp("key-sandbox-tmp-"),
      false,
    );
    const privateHome = indexOf(command, "--tmpfs", home);
    const [[guide, guidePath], [durable, durablePath], [ai, aiPath]] = RECALL_MOUNTS;

    expect(RECALL).toContain(guidePath);
    expect(indexOf(command, "--ro-bind", guide, guidePath)).toBeGreaterThan(privateHome);
    expect(indexOf(command, "--ro-bind", durable, durablePath)).toBeGreaterThan(privateHome);
    expect(indexOf(command, "--ro-bind", ai, aiPath)).toBeGreaterThan(privateHome);
    expect([guidePath, durablePath, aiPath]).toEqual([
      join(home, ".key-recall", "RECALL.md"),
      join(home, ".key-recall", "pi-durable.d.ts"),
      join(home, ".key-recall", "pi-ai.d.ts"),
    ]);
    const instructions = readFileSync(guide, "utf8");
    expect(instructions).toContain("pi-durable.d.ts");
    expect(instructions).toContain("pi-ai.d.ts");
    expect(readFileSync(durable, "utf8")).toContain("export type EntryRecord");
    expect(readFileSync(ai, "utf8")).toContain("export type Message");
  });

  test("no writable mount of home, and every writable mount is bound at its own path", () => {
    const config = loaded();
    const command = sandboxCommand(
      temp("key-sandbox-writable-"),
      daemon,
      config,
      temp("key-sandbox-tmp-"),
      false,
    );
    const root = indexOf(command, "--ro-bind", "/", "/");

    expect(indexOf(command, "--bind", home, home)).toBe(-1);
    for (const mount of config.mount) {
      const option = mount.readonly === true ? "--ro-bind" : "--bind";
      expect(indexOf(command, option, mount.path, mount.path)).toBeGreaterThan(root);
    }
  });

  test("binds the main repository's git dir for a linked worktree", () => {
    setGitCheckout(worktree, join(repository, ".git"), "worktree");

    const command = sandboxCommand(
      worktree,
      daemon,
      { mount: [] },
      temp("key-sandbox-tmp-"),
      false,
    );

    expect(binds(command)).toEqual(["/tmp", worktree, join(repository, ".git")]);
  });

  test("binds a repository's own git dir", () => {
    setGitCheckout(repository, join(repository, ".git"), "main");

    const command = sandboxCommand(
      repository,
      daemon,
      { mount: [] },
      temp("key-sandbox-tmp-"),
      false,
    );

    expect(binds(command)).toEqual(["/tmp", repository, join(repository, ".git")]);
  });

  test("binds no git dir when the cwd is not a repository", () => {
    const cwd = temp("key-sandbox-plain-");

    expect(
      binds(sandboxCommand(cwd, daemon, { mount: [] }, temp("key-sandbox-tmp-"), false)),
    ).toEqual(["/tmp", cwd]);
  });

  test("a detached HEAD has no branch, and binds its git dir all the same", async () => {
    setGitCheckout(detached, join(detached, ".git"));

    expect(
      binds(sandboxCommand(detached, daemon, { mount: [] }, temp("key-sandbox-tmp-"), false)),
    ).toEqual(["/tmp", detached, join(detached, ".git")]);
    // Git exits 1 there with no short HEAD name: no answer, not a failure, so the branch probe
    // answers nothing rather than throwing.
    const failure: unknown = await fakeGit(
      ["symbolic-ref", "--quiet", "--short", "HEAD"],
      detached,
    ).catch((error: unknown) => error);
    expect(noAnswer(failure)).toBe(true);
  });
});

/** A real connection that counts its closes; the daemon it names never starts. */
class CountingConnection extends Connection {
  closes = 0;
  constructor() {
    super({ command: [daemon] });
  }
  override close(): Promise<void> {
    this.closes++;
    return super.close();
  }
}

describe("sandboxEnv", () => {
  test("the connection closes on the abort signal, and not before", async () => {
    const controller = new AbortController();
    const connection = new CountingConnection();
    const env = new RemoteExecutionEnv({ connection, id: "counting", cwd: "/cwd" });
    sandboxEnv(
      7 as ConversationId,
      "/cwd",
      daemon,
      { mount: [] },
      withAbortSignal(controller.signal, context),
      { tmp: temp("key-sandbox-tmp-"), readOnly: false, open: () => ({ connection, env }) },
    );

    expect(connection.closes).toBe(0);

    controller.abort();
    expect(connection.closes).toBe(1);
    await expect(connection.info()).rejects.toThrow("Connection closed");
  });
});
