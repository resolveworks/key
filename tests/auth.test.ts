import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { FileCredentialStore } from "../src/auth.ts";

const authPath = (): string => join(mkdtempSync(join(tmpdir(), "key-auth-")), "auth.json");

describe("FileCredentialStore", () => {
  test("writes credentials to a private file a new store can read", async () => {
    const path = authPath();
    const credential = { type: "api_key", key: "sk-test" } as const;
    await new FileCredentialStore(path).modify("deepseek", async () => credential);
    expect(await new FileCredentialStore(path).read("deepseek")).toEqual(credential);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
      deepseek: { type: "api_key", key: "sk-test" },
    });
  });

  test("deleting one credential leaves its neighbours", async () => {
    const path = authPath();
    const store = new FileCredentialStore(path);
    await store.modify("one", async () => ({ type: "api_key", key: "one" }));
    await store.modify("two", async () => ({ type: "api_key", key: "two" }));

    await store.delete("one");
    expect(await store.list()).toEqual([{ providerId: "two", type: "api_key" }]);
    expect(await store.read("two")).toEqual({ type: "api_key", key: "two" });
  });
});
