// A restart is the crash-recovery path: a new Harness on the same storage takes up the work the
// first one left, and nothing it already committed happens twice.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { AgentDoc, type ConversationRecord, type Harness } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelPreferencesDoc } from "../src/models.ts";
import { FakeEnv } from "./git.ts";
import {
  entries,
  type KeySetup,
  keySetup,
  MODEL,
  openKey,
  ReopenableStorage,
  requestText,
  route,
  run,
  turn,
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

/** Every conversation a task owns: the foreground children of the runs in this harness. */
async function childConversations(harness: Harness): Promise<readonly ConversationRecord[]> {
  return harness.commit(
    async (tx) =>
      (await tx.scanConversations({}, 100)).items.filter((item) => item.owner !== undefined),
    context,
  );
}

/** A delegation the model makes instead of editing the checkout itself. */
function delegate(
  name: string,
  prompt: string,
  callId: string,
  role: "worker" | "researcher" = "worker",
): AssistantMessage {
  return fauxAssistantMessage(
    fauxToolCall("delegate", { role, description: name, name, prompt }, { id: callId }),
    {
      stopReason: "toolUse",
    },
  );
}

describe("restart", () => {
  it.each(["worker", "researcher"] as const)("keeps the %s model over restart", async (role) => {
    const setup = keySetup(
      fauxProvider({ models: [{ id: "faux-1" }, { id: "faux-2", reasoning: true }] }),
    );
    const env = new FakeEnv();
    const storage = new ReopenableStorage();
    const first = await openKey(storage, setup, env);
    opened.push(first);
    const alternate = { provider: "faux", modelId: "faux-2" } as const;

    const busy = unanswered();
    const parent: FauxResponseStep = (request) =>
      request.messages.at(-1)?.role === "toolResult"
        ? turn("integrated after restart")
        : delegate("kid", "do the work", "call-kid", role);
    const step = route(parent, { "do the work": busy.step });
    setup.faux.setResponses([step, step, step]);

    const { submission, conversation: parentId } = await run(first, "split the work");
    await busy.reached;
    const [child] = await childConversations(first);
    expect(child).toBeDefined();
    const childId = child.id;

    const second = await restart(storage, first, setup, env);
    opened.push(second);
    // Changing startup preferences must not reselect the resumed child's model.
    await second.commit(async (tx) => {
      (await tx.doc(ModelPreferencesDoc)).subagent = { scope: [alternate], default: alternate };
    }, context);
    const finish: FauxResponseStep = (request) => {
      if (requestText(request.messages).includes("do the work"))
        return fauxAssistantMessage("child done");
      if (request.messages.some((message) => message.role === "toolResult"))
        return fauxAssistantMessage("integrated after restart");
      throw new Error("restart: the parent asked again instead of resuming its tool call");
    };
    setup.faux.setResponses([finish, finish, finish]);
    second.resume();
    const resumed = await second.submission(submission.id, context);
    if (resumed === undefined) throw new Error(`no submission #${submission.id}`);
    expect((await resumed.wait(context)).status).toBe("done");

    expect((await second.snapshot(ModelPreferencesDoc, context))?.subagent).toEqual({
      scope: [alternate],
      default: alternate,
    });
    expect((await second.snapshot(AgentDoc, childId, context))?.model).toEqual(MODEL);
    const childTranscript = await entries(second, childId);
    expect(JSON.stringify(childTranscript)).toContain("child done");
    expect(JSON.stringify(await entries(second, parentId))).toContain("integrated after restart");
  });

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

  it("a running child resumes in its own conversation and answers once", async () => {
    const setup = keySetup();
    const env = new FakeEnv();
    const storage = new ReopenableStorage();
    const first = await openKey(storage, setup, env);
    opened.push(first);
    const busy = unanswered();
    const parent: FauxResponseStep = (request) =>
      request.messages.at(-1)?.role === "toolResult"
        ? turn("integrated once")
        : delegate("kid", "do the work", "call-kid");
    const step = route(parent, { "do the work": busy.step });
    setup.faux.setResponses([step, step, step]);

    const { submission, conversation: parentId } = await run(first, "split the work");
    await busy.reached;
    const before = await childConversations(first);
    expect(before).toHaveLength(1);
    const childId = before[0].id;
    expect(
      (await entries(first, childId)).filter((entry) => entry.kind === "pi.user"),
    ).toHaveLength(1);
    expect(
      (await entries(first, childId)).filter((entry) => entry.kind === "pi.assistant"),
    ).toEqual([]);
    expect(
      (await entries(first, parentId)).filter((entry) => entry.kind === "pi.tool-result"),
    ).toEqual([]);

    const second = await restart(storage, first, setup, env);
    opened.push(second);
    const finish: FauxResponseStep = (request) => {
      if (requestText(request.messages).includes("do the work"))
        return fauxAssistantMessage("child done");
      if (request.messages.at(-1)?.role === "toolResult")
        return fauxAssistantMessage("integrated once");
      throw new Error("restart: the parent asked again instead of resuming its tool call");
    };
    setup.faux.setResponses([finish, finish, finish]);
    second.resume();
    const resumed = await second.submission(submission.id, context);
    if (resumed === undefined) throw new Error(`no submission #${submission.id}`);
    expect((await resumed.wait(context)).status).toBe("done");

    const after = await childConversations(second);
    expect(after.map(({ id }) => id)).toEqual([childId]);
    const child = await entries(second, childId);
    expect(child.filter((entry) => entry.kind === "pi.user")).toHaveLength(1);
    expect(child.filter((entry) => entry.kind === "pi.assistant")).toHaveLength(1);
    expect(JSON.stringify(child)).toContain("child done");

    const parentTranscript = await entries(second, parentId);
    expect(parentTranscript.filter((entry) => entry.kind === "pi.tool-result")).toHaveLength(1);
    expect(JSON.stringify(parentTranscript)).toContain("child done");
    expect(JSON.stringify(parentTranscript)).toContain("integrated once");
    const all = await second.commit(
      async (tx) => (await tx.scanConversations({}, 100)).items,
      context,
    );
    expect(all.filter(({ owner }) => owner === undefined).map(({ id }) => id)).toEqual([parentId]);
  });

  it("does not ask an answered child again after a restart", async () => {
    const setup = keySetup();
    const env = new FakeEnv();
    const storage = new ReopenableStorage();
    const first = await openKey(storage, setup, env);
    opened.push(first);
    const childB = unanswered();
    const parent: FauxResponseStep = (request) =>
      request.messages.at(-1)?.role === "toolResult"
        ? turn("integrated")
        : fauxAssistantMessage(
            [
              fauxToolCall(
                "delegate",
                { role: "worker", description: "Do a", name: "kid-a", prompt: "do a" },
                { id: "call-a" },
              ),
              fauxToolCall(
                "delegate",
                { role: "worker", description: "Do b", name: "kid-b", prompt: "do b" },
                { id: "call-b" },
              ),
            ],
            { stopReason: "toolUse" },
          );
    const step = route(parent, {
      "do a": fauxAssistantMessage("child a done"),
      "do b": childB.step,
    });
    setup.faux.setResponses([step, step, step]);

    const { submission, conversation: parentId } = await run(first, "split the work");
    await childB.reached;
    let childA: ConversationRecord | undefined;
    await vi.waitFor(
      async () => {
        const children = await childConversations(first);
        expect(children).toHaveLength(2);
        for (const child of children) {
          const transcript = requestText(
            (await entries(first, child.id)).flatMap((entry) => entry.model ?? []),
          );
          if (transcript === "do a") childA = child;
        }
        if (childA === undefined) throw new Error("no answered child");
        const answered = await entries(first, childA.id);
        expect(answered.filter((entry) => entry.kind === "pi.assistant")).toHaveLength(1);
      },
      { interval: 5 },
    );
    const childIds = (await childConversations(first)).map(({ id }) => id);

    const second = await restart(storage, first, setup, env);
    opened.push(second);
    const finish: FauxResponseStep = (request) => {
      const text = requestText(request.messages);
      if (text.includes("do a")) return fauxAssistantMessage("child a asked twice");
      if (text.includes("do b")) return fauxAssistantMessage("child b done");
      if (request.messages.at(-1)?.role === "toolResult")
        return fauxAssistantMessage("integrated after restart");
      throw new Error("restart: the parent asked again instead of resuming its tool call");
    };
    setup.faux.setResponses([finish, finish, finish, finish]);
    second.resume();
    const resumed = await second.submission(submission.id, context);
    if (resumed === undefined) throw new Error(`no submission #${submission.id}`);
    expect((await resumed.wait(context)).status).toBe("done");

    expect((await childConversations(second)).map(({ id }) => id).sort()).toEqual(
      [...childIds].sort(),
    );
    for (const id of childIds) {
      const transcript = await entries(second, id);
      expect(transcript.filter((entry) => entry.kind === "pi.user")).toHaveLength(1);
      expect(transcript.filter((entry) => entry.kind === "pi.assistant")).toHaveLength(1);
    }
    if (childA === undefined) throw new Error("no answered child");
    const childATranscript = await entries(second, childA.id);
    expect(JSON.stringify(childATranscript)).not.toContain("asked twice");

    const parentTranscript = await entries(second, parentId);
    expect(parentTranscript.filter((entry) => entry.kind === "pi.tool-result")).toHaveLength(2);
    const delivered = JSON.stringify(parentTranscript);
    expect(delivered.split("child a done")).toHaveLength(2);
    expect(delivered).toContain("child b done");
    expect(delivered).toContain("integrated after restart");
  });
});
