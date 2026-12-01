// The command line's own surface, driven as the shell drives it: one node process per command.
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";

const run = promisify(execFile);
const main = join(import.meta.dirname, "..", "src", "main.ts");

describe("key commands", () => {
  test("help offers the host command, and no serve alias", async () => {
    const { stdout } = await run(process.execPath, [main, "--help"]);
    expect(stdout).toMatch(/^\s+host\s/m);
    expect(stdout).not.toMatch(/^\s+serve\s/m);
  });

  test("serve is no longer a command", async () => {
    const failure = await run(process.execPath, [main, "serve"]).then(
      () => undefined,
      (error: { code: number; stderr: string }) => error,
    );
    expect(failure?.code).toBe(1);
    expect(failure?.stderr).toContain('unknown command "serve"');
  });
});
