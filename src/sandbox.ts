// One conversation's bubblewrap sandbox: a private home, the mounts the host declares, and the
// environment inherited as it is.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { Connection, RemoteExecutionEnv } from "@earendil-works/pi-env";
import { dataDir, sandboxFile } from "./config.ts";
import { CONTEXT_MOUNTS } from "./context.ts";
import { noAnswer } from "./git.ts";

const home = homedir();
// Where pnpm keeps its store operation locks, and where the session sockets live.
const runtimeDirectory = join("/run/user", String(userInfo().uid));
const sshDropIns = "/etc/ssh/ssh_config.d";

export type SandboxManifest = {
  readonly mount: readonly { readonly path: string; readonly readonly?: boolean }[];
};

/** Replace `~` with the host home throughout a parsed manifest. */
function expand(value: unknown): unknown {
  if (typeof value === "string") return value.replaceAll("~", home);
  if (Array.isArray(value)) return value.map(expand);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, expand(item)]));
  return value;
}

/** Read and expand the config directory's `sandbox.json`: the mounts every conversation gets. */
export function loadSandboxManifest(file = sandboxFile()): SandboxManifest {
  return expand(JSON.parse(readFileSync(file, "utf8"))) as SandboxManifest;
}

export type Sandbox = { readonly connection: Connection; readonly env: RemoteExecutionEnv };

/** Per-conversation isolation and workspace access. */
export type SandboxOptions = {
  /** The host process's private tmp root: a conversation's `/tmp` lives below it. */
  readonly tmp: string;
  /** A researcher reads the project and its git dir; a worker or coordinator writes them. */
  readonly readOnly: boolean;
};

/** The main repository's `.git`, which a linked worktree's commits write through the read-only host. */
function gitCommonDir(cwd: string): string | undefined {
  try {
    return (
      execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || undefined
    );
  } catch (error) {
    // A plain directory has no git dir to bind; git's other failures are real.
    if (noAnswer(error)) return undefined;
    throw error;
  }
}

/** The bwrap argv that starts the sandbox, before `Connection` appends `serve --token`. */
export function sandboxCommand(
  cwd: string,
  daemon: string,
  config: SandboxManifest,
  tmp: string,
  readOnly: boolean,
): string[] {
  const gitDir = gitCommonDir(cwd);
  const bind = readOnly ? "--ro-bind" : "--bind";
  return [
    "bwrap",
    "--ro-bind",
    "/",
    "/",
    // OpenSSH rejects included config owned by an unmapped UID, including host root.
    ...(existsSync(sshDropIns) ? ["--tmpfs", sshDropIns, "--remount-ro", sshDropIns] : []),
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    // The conversation's own /tmp, kept between its invocations and rebuilt for the next host.
    "--bind",
    tmp,
    "/tmp",
    // Fresh locks for pnpm, and the host's session sockets masked: ro-bind blocks
    // writes, not connect().
    "--tmpfs",
    runtimeDirectory,
    // The host home is private; only the declared mounts below enter it.
    "--tmpfs",
    home,
    ...CONTEXT_MOUNTS.flatMap(([source, destination]) => ["--ro-bind", source, destination]),
    // Recall reads the session store: SQLite's WAL serves a reader while the host writes, so this
    // mount is for reading only. Ahead of the declared mounts, so a manifest can still take it over.
    "--ro-bind",
    dataDir(),
    dataDir(),
    ...config.mount.flatMap(({ path, readonly }) => [
      readonly === true ? "--ro-bind" : "--bind",
      path,
      path,
    ]),
    bind,
    cwd,
    cwd,
    ...(gitDir === undefined ? [] : [bind, gitDir, gitDir]),
    // The daemon lives in the pnpm store, which is writable by design: make the binary itself read-only.
    "--ro-bind",
    daemon,
    daemon,
    "--die-with-parent",
    "--chdir",
    cwd,
    "--",
    daemon,
  ];
}

/** Open one conversation's sandbox: its connection starts lazily and restarts after loss. */
export function openSandbox(
  conversationId: ConversationId,
  cwd: string,
  daemon: string,
  config: SandboxManifest,
  options: SandboxOptions,
): Sandbox {
  const tmp = join(options.tmp, String(conversationId));
  mkdirSync(tmp, { recursive: true });
  const connection = new Connection({
    command: sandboxCommand(cwd, daemon, config, tmp, options.readOnly),
    onLog: (text) => console.error("sandbox:", text),
  });
  const env = new RemoteExecutionEnv({
    connection,
    id: `bwrap:${conversationId}`,
    cwd,
  });
  return { connection, env };
}

/** One invocation's environment: the invocation that built it is the sandbox's whole lifetime, so its abort signal is the close. */
export function sandboxEnv(
  conversationId: ConversationId,
  cwd: string,
  daemon: string,
  config: SandboxManifest,
  context: Context,
  options: SandboxOptions & {
    /** The invocation environment's test override. */
    readonly open?: typeof openSandbox;
  },
): ExecutionEnv {
  const open = options.open ?? openSandbox;
  const sandbox = open(conversationId, cwd, daemon, config, options);
  const { abortSignal: signal } = context;
  if (signal === undefined) throw new Error("sandboxEnv: the context has no abort signal");
  signal.addEventListener("abort", () => sandbox.connection.close(), { once: true });
  return sandbox.env;
}
