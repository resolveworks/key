import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { hostPath } from "../src/cwd.ts";

describe("hostPath", () => {
  test("normalizes an absolute path without needing it to exist", () => {
    expect(hostPath(`${tmpdir()}/missing/../project`)).toBe(resolve(tmpdir(), "project"));
  });

  test("a bare relative path has no base", () => {
    expect(() => hostPath(".")).toThrow("no directory to resolve . against");
  });

  test("~ is the host's home, with or without a path under it", () => {
    expect(hostPath("~")).toBe(homedir());
    expect(hostPath("~/../project")).toBe(resolve(homedir(), "../project"));
  });
});
