import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, FauxProviderHandle, FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { type ConversationRecord, type Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it } from "vitest";
import { gitCalls, resetGit } from "./git.ts";
import { entries, keySetup, openKey, route, run, turn, unanswered } from "./harness.ts";

const context = BACKGROUND_CONTEXT;

let opened: Harness | undefined;

afterEach(async () => {
  await opened?.close(context);
  opened = undefined;
});

/** One test's harness: the faux model over memory storage, scheduling off until a run asks. */
async function fresh(): Promise<{ readonly faux: FauxProviderHandle; readonly harness: Harness }> {
  const setup = keySetup();
  const harness = await openKey(new MemoryStorage(), setup);
  opened = harness;
  return { faux: setup.faux, harness };
}

/** Every conversation a task owns: the foreground children of the runs in this harness. */
async function childConversations(harness: Harness): Promise<readonly ConversationRecord[]> {
  return harness.commit(
    async (tx) =>
      (await tx.scanConversations({}, 100)).items.filter((item) => item.owner !== undefined),
    context,
  );
}

/** Start a prompt and wait for its whole foreground run, children included. */
async function completed(harness: Harness, prompt: string) {
  const started = await run(harness, prompt);
  expect((await started.submission.wait(context)).status).toBe("done");
  return started;
}

/** A delegation the model makes instead of editing the checkout itself. */
function delegate(name: string, prompt = `task for ${name}`): AssistantMessage {
  return fauxAssistantMessage(
    fauxToolCall("delegate_implementation", { name, prompt }, { id: `call-${name}` }),
    { stopReason: "toolUse" },
  );
}

describe("foreground children", () => {
  it("returns a worker's report and branch to the parent in the same conversation", async () => {
    const { faux, harness } = await fresh();
    resetGit();
    const parent: FauxResponseStep = (request) =>
      request.messages.at(-1)?.role === "toolResult"
        ? turn("integrated")
        : delegate("a", "task for a");
    const step = route(parent, { "task for a": turn("worker report") });
    faux.setResponses([step, step, step]);

    const { conversation: parentId } = await completed(harness, "kick off");
    const transcript = await entries(harness, parentId);
    const delivered = JSON.stringify(transcript.filter((entry) => entry.kind === "pi.tool-result"));

    expect(delivered).toContain("worker report");
    expect(delivered).toContain("worker/a");
    expect(JSON.stringify(transcript)).toContain("integrated");
    expect(transcript.filter((entry) => entry.kind === "pi.user")).toHaveLength(1);
    expect(transcript.filter((entry) => entry.kind === "pi.tool-result")).toHaveLength(1);
    expect(gitCalls().filter(([verb]) => verb === "diff")).toEqual([]);

    const children = await childConversations(harness);
    expect(children).toHaveLength(1);
    expect(JSON.stringify(await entries(harness, children[0].id))).toContain("worker report");

    // The parent kept the whole exchange in its own conversation: no fresh conversation took over.
    const all = await harness.commit(
      async (tx) => (await tx.scanConversations({}, 100)).items,
      context,
    );
    expect(all.filter(({ owner }) => owner === undefined).map(({ id }) => id)).toEqual([parentId]);
  });

  it("runs independent calls in parallel and returns every result in the same run", async () => {
    const { faux, harness } = await fresh();
    let arrived = 0;
    let release!: () => void;
    const both = new Promise<void>((resolve) => (release = resolve));
    const child =
      (report: string): FauxResponseStep =>
      async () => {
        arrived++;
        if (arrived === 2) release();
        await both;
        return turn(report);
      };
    const parent: FauxResponseStep = (request) =>
      request.messages.at(-1)?.role === "toolResult"
        ? turn("integrated both")
        : fauxAssistantMessage(
            [
              fauxToolCall("delegate_implementation", { name: "a", prompt: "task for a" }),
              fauxToolCall("delegate_implementation", { name: "b", prompt: "task for b" }),
            ],
            { stopReason: "toolUse" },
          );
    const step = route(parent, {
      "task for a": child("a report"),
      "task for b": child("b report"),
    });
    faux.setResponses([step, step, step, step]);

    const { conversation: parentId } = await completed(harness, "kick off");
    const transcript = await entries(harness, parentId);

    expect(JSON.stringify(transcript)).toContain("a report");
    expect(JSON.stringify(transcript)).toContain("b report");
    expect(JSON.stringify(transcript)).toContain("integrated both");
    expect(transcript.filter((entry) => entry.kind === "pi.tool-result")).toHaveLength(2);
    expect(transcript.filter((entry) => entry.kind === "pi.user")).toHaveLength(1);
    expect(await childConversations(harness)).toHaveLength(2);
  });

  it("cancels the running child when the parent is aborted", async () => {
    const { faux, harness } = await fresh();
    const stuck = unanswered();
    const parent: FauxResponseStep = (request) =>
      request.messages.at(-1)?.role === "toolResult" ? turn("never") : delegate("a", "task for a");
    const step = route(parent, { "task for a": stuck.step });
    faux.setResponses([step, step, step]);

    const { submission, conversation } = await run(harness, "kick off");
    await stuck.reached;
    const children = await childConversations(harness);
    expect(children).toHaveLength(1);

    const handle = await harness.conversation(conversation, context);
    if (handle === undefined) throw new Error(`no conversation #${conversation}`);
    await handle.abort(context);

    expect(await submission.wait(context)).toMatchObject({
      status: "unanswered",
      reason: "aborted",
    });
    expect(
      (await entries(harness, children[0].id)).filter((entry) => entry.kind === "pi.assistant"),
    ).toEqual([]);
    const delivered = (await entries(harness, conversation)).filter(
      (entry) => entry.kind === "pi.tool-result",
    );
    expect(delivered).toHaveLength(1);
    expect(JSON.stringify(delivered)).toContain("aborted");
  });

  it("returns a stopped child's failure to the parent without aborting the parent", async () => {
    const { faux, harness } = await fresh();
    const stuck = unanswered();
    const parent: FauxResponseStep = (request) =>
      request.messages.at(-1)?.role === "toolResult"
        ? turn("reported the stopped worker")
        : delegate("a");
    const step = route(parent, { "task for a": stuck.step });
    faux.setResponses([step, step, step]);

    const { submission, conversation } = await run(harness, "finish this task");
    await stuck.reached;
    const [child] = await childConversations(harness);
    const handle = await harness.conversation(child.id, context);
    if (handle === undefined) throw new Error(`no conversation #${child.id}`);
    await handle.abort(context);

    expect((await submission.wait(context)).status).toBe("done");
    const transcript = await entries(harness, conversation);
    const result = transcript.find((entry) => entry.kind === "pi.tool-result")?.model?.[0];
    expect(result).toMatchObject({ role: "toolResult", isError: true });
    expect(JSON.stringify(result)).toContain("aborted");
    expect(JSON.stringify(transcript)).toContain("reported the stopped worker");
  });

  it("returns research findings without a worktree", async () => {
    const { faux, harness } = await fresh();
    resetGit();
    const parent: FauxResponseStep = (request) =>
      request.messages.at(-1)?.role === "toolResult"
        ? turn("integrated findings")
        : fauxAssistantMessage(fauxToolCall("delegate_research", { prompt: "investigate auth" }), {
            stopReason: "toolUse",
          });
    const step = route(parent, { "investigate auth": turn("RESEARCH-FINDINGS") });
    faux.setResponses([step, step, step]);

    const { conversation: parentId } = await completed(harness, "kick off");
    const transcript = await entries(harness, parentId);

    expect(JSON.stringify(transcript)).toContain("RESEARCH-FINDINGS");
    expect(JSON.stringify(transcript)).toContain("integrated findings");
    expect(JSON.stringify(transcript)).not.toContain("<worker");
    expect(gitCalls().filter(([verb]) => verb === "worktree" || verb === "for-each-ref")).toEqual(
      [],
    );
    expect(await childConversations(harness)).toHaveLength(1);
  });
});
