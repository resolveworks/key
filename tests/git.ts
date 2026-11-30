// Git reduced to a recorder: a test cares that Key issues the right git command, never what git
// does with it. Anything the fake was not asked to answer fails loudly.
import type { Context } from "@earendil-works/chord/context";
import type { Result, ShellExecOptions, ShellExecResult } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { Git } from "../src/git.ts";

/** Where every path in a test begins: nothing on disk, just the env's `cwd`. */
export const REPO = "/key/repo";

/** The harness environment: nothing on disk, and no test runs a process through it. */
export class FakeEnv extends NodeExecutionEnv {
  constructor() {
    super({ cwd: REPO });
  }

  override async exec(
    command: string | readonly string[],
    _options: ShellExecOptions | undefined,
    _context: Context,
  ): Promise<Result<ShellExecResult, never>> {
    throw new Error(`fake env: no answer for ${JSON.stringify(command)}`);
  }
}

let calls: readonly (readonly string[])[] = [];
let diff = "";
let refs = "";
let checkouts = new Map<
  string,
  { readonly commonDir: string; readonly head: string | undefined }
>();

/** Every git invocation, as its argument vector, in order. */
export function gitCalls(): readonly (readonly string[])[] {
  return calls;
}

/** Forget the git calls, diff, refs and checkouts recorded so far. */
export function resetGit(): void {
  calls = [];
  diff = "";
  refs = "";
  checkouts = new Map();
}

export function setGitDiff(value: string): void {
  diff = value;
}

/** The object names a branch probe answers: empty means the branch is absent. */
export function setGitRefs(value: string): void {
  refs = value;
}

/** Make `cwd` a checkout: git answers its repository's `commonDir` from there, and `head` as the
 * short name of HEAD — leave `head` out for a detached HEAD. Every other directory is outside any
 * repository, which git answers with no common dir at all. */
export function setGitCheckout(cwd: string, commonDir: string, head?: string): void {
  checkouts = new Map(checkouts).set(cwd, { commonDir, head });
}

/** Git's failure with an exit code, shaped as the port rethrows it: the child's error is `cause`. */
function gitExit(exit: number): Error {
  return new Error(`fake git: exit ${exit}`, { cause: { code: exit } });
}

/** The common dir probe, the one question the sandbox and the workspace ask git. */
const commonDirProbe = "rev-parse --path-format=absolute --git-common-dir";

/** The fake git port: records every call and answers the small surface Key consumes. */
export const fakeGit: Git = async (args, cwd) => {
  calls = [...calls, args];
  const verb = args[0] === "-C" ? args[2] : args[0];
  const checkout = checkouts.get(args[0] === "-C" ? args[1] : cwd);
  if (verb === "diff") return diff;
  if (verb === "for-each-ref") return refs;
  if (args.join(" ") === commonDirProbe) {
    if (checkout === undefined) throw gitExit(128);
    return `${checkout.commonDir}\n`;
  }
  if (verb === "symbolic-ref") {
    if (checkout === undefined) {
      if (args[0] === "-C") throw gitExit(128);
      return "";
    }
    if (checkout.head === undefined) throw gitExit(1);
    return checkout.head;
  }
  if (verb === "worktree") return "";
  throw new Error(`fake git: no answer for ${JSON.stringify(args)}`);
};

/** The same git through the synchronous seam: `tests/sandbox.test.ts` puts this in `execFileSync`'s
 * place, so the sandbox's probe is answered here and never runs a process. */
export function fakeExecFileSync(
  command: string,
  args: readonly string[],
  options: { readonly cwd?: string },
): string {
  if (command !== "git" || args.join(" ") !== commonDirProbe) {
    throw new Error(`fake git: no answer for ${JSON.stringify([command, ...args])}`);
  }
  calls = [...calls, args];
  const checkout = checkouts.get(options.cwd ?? "");
  // `execFileSync` reports the exit as `status`, where the port reports it as `code`.
  if (checkout === undefined) {
    throw Object.assign(new Error("fake git: not a repository"), { status: 128 });
  }
  return `${checkout.commonDir}\n`;
}
