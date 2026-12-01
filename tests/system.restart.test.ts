// A restart is the crash-recovery path: a new Harness on the same storage takes up the work the
// first one left, and nothing it already committed happens twice.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { Harness } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeEnv } from "./git.ts";
import {
  cascade,
  conversationOf,
  entries,
  type KeySetup,
  keySetup,
  openKey,
  ReopenableStorage,
  requestText,
  route,
  run,
  unanswered,
} from "./harness.ts";

const context = BACKGROUND_CONTEXT;

const opened: Harness[] = [];

afterEach(async () => {
  for (const harness of opened.splice(0)) await harness.close(context);
});

/** Close one host process and start its replacement on the same storage: that is a restart. */
async function restart(
  storage: ReopenableStorage,
  harness: Harness,
  setup: KeySetup,
  env: FakeEnv,
) {
  await harness.close(context);
  opened.splice(opened.indexOf(harness), 1);
  storage.reopen();
  return openKey(storage, setup, env);
}

const nameOf = (record: { readonly input: unknown }) => {
  const input = record.input as { readonly kind?: string; readonly name?: string };
  return input.kind === "worker" ? input.name : undefined;
};
const isSuccessor = (record: { readonly input: unknown }) =>
  (record.input as { readonly kind?: string }).kind === "successor";

describe("restart", () => {
  it("a direct submission resumes in the same conversation", async () => {
    const setup = keySetup();
    const env = new FakeEnv();
    const storage = new ReopenableStorage();
    const first = await openKey(storage, setup, env);
    opened.push(first);
    const busy = unanswered();
    setup.faux.setResponses([busy.step]);
    const { submission, conversation } = await run(first, "write the report");
    await busy.reached;
    expect((await entries(first, conversation)).map((entry) => entry.kind)).toEqual([
      "pi.user",
      "pi.system",
    ]);
    const before = await first.commit(
      async (tx) => (await tx.scanConversations({}, 100)).items,
      context,
    );

    const second = await restart(storage, first, setup, env);
    opened.push(second);
    setup.faux.setResponses([fauxAssistantMessage("the report")]);
    second.resume();
    const resumed = await second.submission(submission.id, context);
    if (resumed === undefined) throw new Error(`no submission #${submission.id}`);
    expect((await resumed.wait(context)).status).toBe("done");
    const after = await second.commit(
      async (tx) => (await tx.scanConversations({}, 100)).items,
      context,
    );
    expect(after).toEqual(before);
    expect((await entries(second, conversation)).map((entry) => entry.kind)).toEqual([
      "pi.user",
      "pi.system",
      "pi.assistant",
    ]);
  });

  it("children and their successor survive a restart exactly once", async () => {
    const setup = keySetup();
    const env = new FakeEnv();
    const storage = new ReopenableStorage();
    const first = await openKey(storage, setup, env);
    opened.push(first);
    const childA = unanswered();
    const childB = unanswered();
    const answering = route(fauxAssistantMessage("delegated"), {
      "do a": childA.step,
      "do b": childB.step,
    });
    setup.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall(
            "delegate_implementation",
            { name: "kid-a", prompt: "do a" },
            { id: "call-a" },
          ),
          fauxToolCall(
            "delegate_implementation",
            { name: "kid-b", prompt: "do b" },
            { id: "call-b" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      answering,
      answering,
      answering,
    ]);
    const { submission } = await run(first, "split the work");
    const initial = await first.submission(submission.id, context);
    if (initial === undefined) throw new Error(`no submission #${submission.id}`);
    expect((await initial.wait(context)).status).toBe("done");
    const minted = await vi.waitFor(async () => {
      const records = await cascade(first);
      expect(records.filter(isSuccessor)).toHaveLength(1);
      return records;
    });
    const mintedChildren = minted.filter((record) => nameOf(record) !== undefined);
    expect(mintedChildren.map(nameOf)).toEqual(["kid-a", "kid-b"]);
    const conversations = new Map(
      await Promise.all(
        mintedChildren.map(
          async (child) => [child.id, await conversationOf(first, child.id)] as const,
        ),
      ),
    );

    const second = await restart(storage, first, setup, env);
    opened.push(second);
    const finish = route(fauxAssistantMessage("successor done"), {
      "do a": fauxAssistantMessage("child a done"),
      "do b": fauxAssistantMessage("child b done"),
    });
    setup.faux.setResponses([finish, finish, finish]);
    second.resume();
    const after = await vi.waitFor(async () => {
      const current = await cascade(second);
      expect(current).toHaveLength(minted.length);
      for (const record of current) expect(record.state.status).toBe("terminal");
      return current;
    });
    expect(after.map((record) => record.id).sort()).toEqual(
      minted.map((record) => record.id).sort(),
    );
    const children = after.filter((record) => nameOf(record) !== undefined);
    expect(children.map(nameOf)).toEqual(["kid-a", "kid-b"]);
    const successors = after.filter(isSuccessor);
    expect(successors).toHaveLength(1);
    expect(successors[0]?.input).toMatchObject({
      kind: "successor",
      on: children.map((record) => record.id),
      handoff: "delegated",
    });
    const opening = requestText(
      (await entries(second, await conversationOf(second, successors[0].id))).flatMap(
        (entry) => entry.model ?? [],
      ),
    );
    expect(opening).toContain("<handoff>\ndelegated\n</handoff>");
    expect(successors[0]?.state.outcome).toEqual({
      status: "completed",
      result: "successor done",
    });
    const answers = ["child a done", "child b done"];
    for (const [index, child] of children.entries()) {
      const original = conversations.get(child.id);
      if (original === undefined) throw new Error(`no conversation of task #${child.id}`);
      // A resumed child answers in the one conversation it already owned, not in a second.
      expect(await conversationOf(second, child.id)).toBe(original);
      expect(JSON.stringify(await entries(second, original))).toContain(answers[index]);
    }
  });
});
