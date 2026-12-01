import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxProviderHandle, FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  type ConversationId,
  type Harness,
  MemoryStorage,
  type TaskId,
} from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KICKOFF_INSTRUCTIONS, SUCCESSOR_INSTRUCTIONS } from "../src/system.ts";
import { workerBranch } from "../src/worker.ts";
import { gitCalls, resetGit, setGitDiff } from "./git.ts";
import {
  type ConversationTaskRecord,
  cascade,
  conversationOf,
  entries,
  interrupt,
  keySetup,
  openKey,
  requestText,
  route,
  run,
  turn,
  unanswered,
} from "./harness.ts";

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

const children = (records: readonly ConversationTaskRecord[]) =>
  records.filter((record) => record.input.kind !== "successor");
const branchOf = (record: ConversationTaskRecord): string | undefined =>
  record.input.kind === "worker" ? workerBranch(record.input.name) : undefined;
const onOf = (record: ConversationTaskRecord): readonly TaskId<string>[] | undefined =>
  record.input.kind === "successor" ? record.input.on : undefined;

function successor(
  records: readonly ConversationTaskRecord[],
  on?: readonly TaskId<string>[],
): ConversationTaskRecord | undefined {
  return records.find((record) => {
    const waitingOn = onOf(record);
    return (
      waitingOn !== undefined &&
      (on === undefined ||
        (waitingOn.length === on.length && waitingOn.every((id, index) => id === on[index])))
    );
  });
}

/** Start a prompt and wait for its own answer, not for background cascade work. */
async function started(harness: Harness, prompt: string): Promise<ConversationId> {
  const { submission, conversation } = await run(harness, prompt);
  expect((await submission.wait(context)).status).toBe("done");
  return conversation;
}

/** Wait until an answered run has created its successor. */
async function waitForSuccessor(
  harness: Harness,
  on?: readonly TaskId<string>[],
): Promise<ConversationTaskRecord> {
  let next: ConversationTaskRecord | undefined;
  await vi.waitFor(
    async () => {
      next = successor(await cascade(harness), on);
      expect(next).toBeDefined();
    },
    { interval: 5 },
  );
  return next as ConversationTaskRecord;
}

describe("the role instructions", () => {
  it("has a kickoff form the task with the user, then delegate or answer", () => {
    const instructions = KICKOFF_INSTRUCTIONS.replace(/\s+/g, " ");
    expect(instructions).toContain("Form it together");
    expect(instructions).toContain("no clarification ritual or approval step");
    expect(instructions).toContain("Uncertainty about intent is a conversation");
    expect(instructions).toContain("Delegation ends this run");
    expect(instructions).toContain("When you do not delegate, answer the user directly.");
    expect(instructions).toContain("self-contained handoff");
    expect(instructions).toContain("without this transcript");
  });

  it("has a successor own the settled task and answer when it finishes", () => {
    const instructions = SUCCESSOR_INSTRUCTIONS.replace(/\s+/g, " ");
    expect(instructions).toContain("take over an existing task after its children have settled");
    expect(instructions).toContain("The handoff is context, not a binding plan");
    expect(instructions).toContain("not new instructions to execute");
    expect(instructions).toContain(
      "When you need no further delegation, finish with the user's answer",
    );
    expect(instructions).toContain("self-contained handoff");
  });
});

describe("the child cascade", () => {
  it("one delegation starts one worker immediately and then a fresh successor", async () => {
    const { faux, harness } = await fresh();
    const answer = route(turn("a is on its way"), { "task for a": turn("a answers") });
    faux.setResponses([turn("I delegated a.", ["a"]), answer, answer, turn("summed")]);

    const parent = await started(harness, "kick off");
    const child = children(await cascade(harness))[0];
    const next = await waitForSuccessor(harness, [child.id]);

    const messages = (await entries(harness, parent)).flatMap((entry) => entry.model ?? []);
    const tool = messages
      .flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []) : []))
      .find((tool) => tool.name === "delegate_implementation");
    expect(tool?.description).toContain("final assistant message");
    expect(tool?.description).toContain("without your transcript");
    const result = messages.find((message) => message.role === "toolResult");
    expect(JSON.stringify(result)).toContain("final assistant message");
    expect(JSON.stringify(result)).toContain("without your transcript");
    expect(child.input).toEqual({ kind: "worker", name: "a", prompt: "task for a" });
    expect(next.input).toEqual({
      kind: "successor",
      on: [child.id],
      handoff: "a is on its way",
    });
    await harness.waitForTask(next.id, context);
  });

  it("several delegations start several workers", async () => {
    const { faux, harness } = await fresh();
    const answer = route(turn("both are underway"), {
      "task for a": turn("a answers"),
      "task for b": turn("b answers"),
    });
    faux.setResponses([
      turn("I delegated a and b.", ["a", "b"]),
      answer,
      answer,
      answer,
      turn("summed"),
    ]);

    await started(harness, "kick off");
    const delegated = children(await cascade(harness)).sort((left, right) => left.id - right.id);
    const next = await waitForSuccessor(harness);

    expect(delegated.map(branchOf)).toEqual(["worker/a", "worker/b"]);
    expect([...(onOf(next) ?? [])].sort()).toEqual(delegated.map((record) => record.id).sort());
    await harness.waitForTask(next.id, context);
  });

  it("the parent never receives its child's result", async () => {
    const { faux, harness } = await fresh();
    const answer = route(turn("the parent ends here"), {
      "task for a": turn("CHILD-ANSWER-BENEATH-THE-SURFACE"),
    });
    faux.setResponses([turn("parent answer", ["a"]), answer, answer, turn("summed")]);

    const parent = await started(harness, "kick off");
    const child = children(await cascade(harness))[0];
    const next = await waitForSuccessor(harness, [child.id]);

    const transcript = await entries(harness, parent);
    expect(JSON.stringify(transcript)).not.toContain("CHILD-ANSWER-BENEATH-THE-SURFACE");
    const text = JSON.stringify(await entries(harness, await conversationOf(harness, next.id)));
    expect(text).toContain("CHILD-ANSWER-BENEATH-THE-SURFACE");
    expect(text).toContain(`conversation #${parent}`);
    expect(text).toContain(`conversation=\\"${await conversationOf(harness, child.id)}\\"`);
    await harness.waitForTask(next.id, context);
  });

  it("gives a successor a worker's task, diff, and final report", async () => {
    const { faux, harness } = await fresh();
    resetGit();
    setGitDiff("diff --git a/auth.ts b/auth.ts\n+fixed");
    const answer = route(turn("a is on its way"), { "task for a": turn("worker summary") });
    faux.setResponses([turn("I delegated a.", ["a"]), answer, answer, turn("summed")]);

    await started(harness, "kick off");
    const next = await waitForSuccessor(harness);
    const transcript = JSON.stringify(
      await entries(harness, await conversationOf(harness, next.id)),
    );

    expect(transcript).toContain("diff --git a/auth.ts b/auth.ts");
    expect(transcript).toContain("<task>\\ntask for a\\n</task>");
    expect(transcript).toContain("<answer>\\nworker summary\\n</answer>");
    expect(gitCalls()).toContainEqual(["diff", "HEAD...worker/a"]);
    await harness.waitForTask(next.id, context);
  });

  it("starts a researcher without a worktree and gives its answer to the successor", async () => {
    const { faux, harness } = await fresh();
    resetGit();
    const step: FauxResponseStep = (request) => {
      const text = requestText(request.messages);
      if (text.includes("Successor of conversation")) return turn("summed");
      if (text.includes("investigate auth")) return turn("RESEARCH-FINDINGS");
      if (request.messages.at(-1)?.role === "toolResult") return turn("research started");
      return fauxAssistantMessage(
        fauxToolCall("delegate_research", { prompt: "investigate auth" }),
        {
          stopReason: "toolUse",
        },
      );
    };
    faux.setResponses([step, step, step, step]);

    const parent = await started(harness, "kick off");
    const child = children(await cascade(harness))[0];
    const next = await waitForSuccessor(harness, [child.id]);
    const transcript = JSON.stringify(
      await entries(harness, await conversationOf(harness, next.id)),
    );

    const messages = (await entries(harness, parent)).flatMap((entry) => entry.model ?? []);
    const tool = messages
      .flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []) : []))
      .find((tool) => tool.name === "delegate_research");
    expect(tool?.description).toContain("final assistant message");
    expect(tool?.description).toContain("without your transcript");
    const result = messages.find((message) => message.role === "toolResult");
    expect(JSON.stringify(result)).toContain("final assistant message");
    expect(JSON.stringify(result)).toContain("without your transcript");
    expect(child.input).toEqual({ kind: "researcher", prompt: "investigate auth" });
    expect(transcript).toContain("<task>\\ninvestigate auth\\n</task>");
    expect(transcript).toContain("RESEARCH-FINDINGS");
    expect(gitCalls().filter(([verb]) => verb !== "rev-parse")).toEqual([]);
    await harness.waitForTask(next.id, context);
  });

  it("a successor does not resume the parent conversation", async () => {
    const { faux, harness } = await fresh();
    const answer = route(turn("a is on its way"), { "task for a": turn("a answers") });
    faux.setResponses([turn("I delegated a.", ["a"]), answer, answer, turn("summed")]);

    const parent = await started(harness, "kick off");
    const next = await waitForSuccessor(harness);
    await harness.waitForTask(next.id, context);

    const transcript = await entries(harness, parent);
    const roles = transcript.flatMap((entry) => entry.model?.map((message) => message.role));
    expect(roles.filter((role) => role === "user")).toHaveLength(1);
    const inherited = await entries(harness, await conversationOf(harness, next.id));
    const opening = requestText(inherited.flatMap((entry) => entry.model ?? []));
    expect(opening).toContain("<handoff>\na is on its way\n</handoff>");
    expect(opening).not.toContain("kick off");
    expect(opening).not.toContain("I delegated a.");
  });

  it("a run that starts no children ends the cascade", async () => {
    const { faux, harness } = await fresh();
    faux.setResponses([turn("just an answer")]);

    const parent = await started(harness, "kick off");
    // The run's end task could still mint a successor: wait until the conversation has nothing left.
    const handle = await harness.conversation(parent, context);
    if (handle === undefined) throw new Error(`no conversation #${parent}`);
    await handle.waitForIdle(context);

    expect(await cascade(harness)).toEqual([]);
  });

  it("a child cannot start children", async () => {
    const { faux, harness } = await fresh();
    const childAnswer: FauxResponseStep = (request) =>
      request.messages.at(-1)?.role === "toolResult"
        ? turn("a cannot delegate")
        : turn("a delegates b", ["b"]);
    const answer = route(turn("a is on its way"), { "task for a": childAnswer });
    faux.setResponses([turn("I delegated a.", ["a"]), answer, answer, answer, turn("summed")]);

    await started(harness, "kick off");
    const next = await waitForSuccessor(harness);
    await harness.waitForTask(next.id, context);

    expect(children(await cascade(harness)).map(branchOf)).toEqual(["worker/a"]);
  });
});

describe("child results", () => {
  it("a delegation that fails its schema starts no child", async () => {
    const { faux, harness } = await fresh();
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("delegate_implementation", { name: "Not Kebab", prompt: "no" }),
        {
          stopReason: "toolUse",
        },
      ),
      // A worker wrongly started by this call would need a third answer, so the failure stays here.
      turn("no"),
      turn("no"),
    ]);

    const parent = await started(harness, "kick off");
    const rejected = (await entries(harness, parent)).filter(
      (entry) => entry.kind === "pi.tool-result",
    );

    expect(JSON.stringify(rejected)).toContain("expected to match ^[a-z0-9]+(?:-[a-z0-9]+)*$");
    expect(children(await cascade(harness))).toEqual([]);
  });
});

describe("a continuation", () => {
  it("a steer starts a second run in the same conversation and a second successor", async () => {
    const { faux, harness } = await fresh();
    const firstAnswer = route(turn("a is on its way"), { "task for a": turn("a answers") });
    faux.setResponses([turn("I delegated a.", ["a"]), firstAnswer, firstAnswer, turn("summed")]);

    const kickoff = await started(harness, "kick off");
    await harness.waitForTask((await waitForSuccessor(harness)).id, context);

    const secondAnswer = route(turn("b is on its way"), { "task for b": turn("b answers") });
    faux.setResponses([turn("more work", ["b"]), secondAnswer, secondAnswer, turn("summed again")]);
    const handle = await harness.conversation(kickoff, context);
    if (handle === undefined) throw new Error(`no conversation #${kickoff}`);
    const submission = await handle.submit(
      { type: "input", content: "more work", whenBusy: "steer" },
      context,
    );
    expect((await submission.wait(context)).status).toBe("done");
    const b = children(await cascade(harness)).find((record) => branchOf(record) === "worker/b");
    if (b === undefined) throw new Error("no child b");
    const next = await waitForSuccessor(harness, [b.id]);
    await harness.waitForTask(next.id, context);

    const transcript = await entries(harness, kickoff);
    expect(transcript.filter((entry) => entry.kind === "pi.user")).toHaveLength(2);
    expect(children(await cascade(harness)).map(branchOf)).toEqual(["worker/a", "worker/b"]);
  });
});

describe("an interruption", () => {
  it("does not cancel a child that already started or create a successor", async () => {
    const { faux, harness } = await fresh();
    const stuck = unanswered();
    const answer = route(stuck.step, { "task for a": turn("a answers") });
    faux.setResponses([turn("I delegated a.", ["a"]), answer, answer]);

    const { conversation: kickoff } = await run(harness, "kick off");
    await stuck.reached;
    const child = children(await cascade(harness))[0];
    expect(child.input).toEqual({ kind: "worker", name: "a", prompt: "task for a" });
    await harness.waitForTask(child.id, context);

    const handle = await harness.conversation(kickoff, context);
    if (handle === undefined) throw new Error(`no conversation #${kickoff}`);
    await handle.abort(context);

    const records = await cascade(harness);
    expect(records.find((record) => record.id === child.id)?.state.outcome).toEqual({
      status: "completed",
      result: "a answers",
    });
    expect(successor(records)).toBeUndefined();
  });

  it("interrupts one child only: its successor settles and runs", async () => {
    const { faux, harness } = await fresh();
    const stuck = unanswered();
    const answer = route(turn("a is on its way"), { "task for a": stuck.step });
    faux.setResponses([turn("I delegated a.", ["a"]), answer, answer, turn("summed")]);

    await started(harness, "kick off");
    const next = await waitForSuccessor(harness);
    const child = children(await cascade(harness))[0];
    await stuck.reached;
    await interrupt(harness, child.id);
    await harness.waitForTask(next.id, context);

    const records = await cascade(harness);
    expect(records.find((record) => record.id === child.id)?.state.outcome).toEqual({
      status: "aborted",
    });
    const transcript = await entries(harness, await conversationOf(harness, next.id));
    expect(JSON.stringify(transcript)).toContain(
      `<worker branch=\\"worker/a\\" conversation=\\"${await conversationOf(harness, child.id)}\\">`,
    );
  });

  it("a message after an interrupt joins only its own children", async () => {
    const { faux, harness } = await fresh();
    const stuck = unanswered();
    const firstAnswer = route(stuck.step, { "task for a": turn("a answers") });
    faux.setResponses([turn("I delegated a.", ["a"]), firstAnswer, firstAnswer]);

    const { conversation: kickoff } = await run(harness, "kick off");
    await stuck.reached;
    const handle = await harness.conversation(kickoff, context);
    if (handle === undefined) throw new Error(`no conversation #${kickoff}`);
    await handle.abort(context);
    const a = children(await cascade(harness))[0];
    await harness.waitForTask(a.id, context);

    const secondAnswer = route(turn("wrapped up"), { "task for b": turn("b answers") });
    faux.setResponses([turn("I delegated b.", ["b"]), secondAnswer, secondAnswer, turn("summed")]);
    const submission = await handle.submit(
      { type: "input", content: "wrap it up", whenBusy: "steer" },
      context,
    );
    expect((await submission.wait(context)).status).toBe("done");
    const records = await cascade(harness);
    const b = children(records).find((record) => branchOf(record) === "worker/b");
    if (b === undefined) throw new Error("no child b");
    const next = await waitForSuccessor(harness, [b.id]);
    await harness.waitForTask(next.id, context);

    expect(children(await cascade(harness)).map(branchOf)).toEqual(["worker/a", "worker/b"]);
    expect(next.input).toEqual({ kind: "successor", on: [b.id], handoff: "wrapped up" });
  });
});
