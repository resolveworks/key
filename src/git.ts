// The host's git, as one function: the port tests fake and the host binds when it installs key.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Run git without a shell in `cwd` and answer its stdout; a nonzero exit is an error. */
export type Git = (args: readonly string[], cwd: string) => Promise<string>;

/** The timeout leaves room for repository-owned checkout hooks. */
export const git: Git = async (args, cwd) => {
  try {
    return (await run("git", args, { cwd, timeout: 600_000 })).stdout;
  } catch (error) {
    const failed = error as { code?: number | string; stderr?: string; message: string };
    throw new Error(
      `key: git ${args[0]} failed (exit ${failed.code}): ${`${failed.stderr ?? ""}${failed.message}`.trim()}`,
      { cause: error },
    );
  }
};

/** Whether git exited without an answer rather than failing: 1 is a probe that has no short name
 * for HEAD — a detached HEAD — and 128 is "not a repository". A missing binary, a permission
 * problem or a corrupt repository is neither, so those stay errors. This is git's whole "no answer"
 * vocabulary, in one place, for the port above and the sandbox's synchronous probe alike. */
export function noAnswer(error: unknown): boolean {
  const exit = exitOf(error);
  return exit === 1 || exit === 128;
}

/** Ask the port a question git may have no answer to, and answer `undefined` where `noAnswer` says
 * it has none: a directory outside any repository, a detached HEAD. */
export async function answer(
  args: readonly string[],
  cwd: string,
  ask: Git = git,
): Promise<string | undefined> {
  try {
    return await ask(args, cwd);
  } catch (error) {
    if (noAnswer(error)) return undefined;
    throw error;
  }
}

/** Git's exit code, whichever seam raised the error: `execFile` reports it as `code`, which `git`
 * above keeps as the `cause` of what it rethrows, and `execFileSync` reports it as `status`. */
function exitOf(error: unknown): unknown {
  const failed = error as { code?: unknown; status?: unknown; cause?: { code?: unknown } };
  return failed.code ?? failed.status ?? failed.cause?.code;
}
