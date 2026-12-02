// A worker runs in a worktree under the key data directory, outside the repo, on its own branch.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  type AgentState,
  type ConversationRecord,
  type Harness,
  MemoryStorage,
  type TaskId,
} from "@earendil-works/pi-durable";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dataDir } from "../src/config.ts";
import { WORKER_INSTRUCTIONS } from "../src/system.ts";
import { ensureWorker } from "../src/worker.ts";
import { fakeGit, gitCalls, REPO, resetGit, setGitRefs } from "./git.ts";
import { keySetup, openKey, requestText, run } from "./harness.ts";

const context = BACKGROUND_CONTEXT;

describe("ensureWorker", () => {
  beforeEach(resetGit);

  it("creates a worktree under the data directory keyed by the task, on branch worker/<name>", async () => {
    const path = await ensureWorker("fix-the-bug", 7 as TaskId, fakeGit, REPO);
    expect(path).toBe(join(dataDir(), "worktrees", "7"));
    expect(gitCalls()).toEqual([
      ["for-each-ref", "--format=%(objectname)", "refs/heads/worker/fix-the-bug"],
      ["worktree", "add", "--quiet", "-b", "worker/fix-the-bug", path, "HEAD"],
    ]);
  });

  it("checks out the branch an earlier run left instead of cutting a new one", async () => {
    setGitRefs("kept-commit\n");
    const path = await ensureWorker("x", 7 as TaskId, fakeGit, REPO);
    expect(gitCalls()).toContainEqual(["worktree", "add", "--quiet", path, "worker/x"]);
    expect(path).toBe(join(dataDir(), "worktrees", "7"));
  });

  it("accepts the checkout a crashed attempt left for the same task", async () => {
    // A rented home: the real data directory is a tmpfs inside a worker's sandbox, but its cwd is bound writable.
    const home = mkdtempSync(join(tmpdir(), "key-home-"));
    vi.stubEnv("HOME", home);
    const path = join(dataDir(), "worktrees", "9000001");
    mkdirSync(path, { recursive: true });
    try {
      const kept = await ensureWorker("fix-the-bug", 9_000_001 as TaskId, fakeGit, REPO);
      expect(kept).toBe(path);
      expect(gitCalls().filter(([verb]) => verb === "worktree")).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("keys two same-named workers in two repositories by their tasks", async () => {
    const here = await ensureWorker("same-name", 7 as TaskId, fakeGit, REPO);
    const there = await ensureWorker("same-name", 8 as TaskId, fakeGit, "/elsewhere/repo");
    expect(here).not.toBe(there);
    expect(gitCalls().filter(([, verb]) => verb === "add")).toHaveLength(2);
  });
});

describe("a worker's run", () => {
  const harnesses: Harness[] = [];

  beforeEach(resetGit);

  afterEach(async () => {
    for (const harness of harnesses.splice(0)) await harness.close(context);
  });

  /** Every conversation a task owns: the foreground children of the runs in this harness. */
  async function childConversations(harness: Harness): Promise<readonly ConversationRecord[]> {
    return harness.commit(
      async (tx) =>
        (await tx.scanConversations({}, 100)).items.filter((item) => item.owner !== undefined),
      context,
    );
  }

  async function runWorker(name: string): Promise<{
    readonly harness: Harness;
    readonly conversation: ConversationRecord;
  }> {
    const setup = keySetup();
    const answer: FauxResponseStep = (request) => {
      if (requestText(request.messages).includes("ask the worker"))
        return fauxAssistantMessage("worker report");
      if (request.messages.at(-1)?.role === "toolResult")
        return fauxAssistantMessage("parent done");
      return fauxAssistantMessage(
        fauxToolCall("delegate", {
          role: "worker",
          description: "Complete the worker task",
          name,
          prompt: "ask the worker",
        }),
        { stopReason: "toolUse" },
      );
    };
    setup.faux.setResponses([answer, answer, answer]);
    const harness = await openKey(new MemoryStorage(), setup);
    harnesses.push(harness);
    const { submission } = await run(harness, "start the worker");
    expect((await submission.wait(context)).status).toBe("done");
    const children = await childConversations(harness);
    if (children.length !== 1) throw new Error(`expected one worker, got ${children.length}`);
    return { harness, conversation: children[0] };
  }

  async function agentState(
    harness: Harness,
    id: ConversationRecord["id"],
  ): Promise<AgentState | undefined> {
    const conversation = await harness.conversation(id, context);
    const watch = await conversation?.watch(context);
    return watch?.value.docs["pi.agent"] as AgentState | undefined;
  }

  it("runs inside its worktree and retires the checkout after its report", async () => {
    const { harness, conversation } = await runWorker("fix-the-bug");
    const agent = await agentState(harness, conversation.id);
    if (conversation.owner === undefined) throw new Error("the worker is not task-owned");
    const path = join(dataDir(), "worktrees", String(conversation.owner.taskId));
    expect(agent?.cwd).toBe(path);
    expect(agent?.instructions).toBe(WORKER_INSTRUCTIONS);
    expect(gitCalls()).toContainEqual([
      "worktree",
      "add",
      "--quiet",
      "-b",
      "worker/fix-the-bug",
      path,
      "HEAD",
    ]);
    expect(gitCalls()).toContainEqual(["worktree", "remove", "--force", path]);
  });
});
