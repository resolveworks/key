import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, FauxProviderHandle, FauxResponseStep } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type JsonObject,
} from "@earendil-works/pi-ai";
import { groqProvider } from "@earendil-works/pi-ai/providers/groq";
import {
  AgentDoc,
  type ConversationRecord,
  type EntryRecord,
  type Harness,
  MemoryStorage,
} from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it } from "vitest";
import type { Git } from "../src/git.ts";
import { ModelPreferencesDoc, type ModelSelection } from "../src/models.ts";
import { keySystem, RESEARCHER_INSTRUCTIONS, WORKER_INSTRUCTIONS } from "../src/system.ts";
import { fakeGit, gitCalls, resetGit } from "./git.ts";
import {
  entries,
  type KeySetup,
  keySetup,
  MODEL,
  openKey,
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
async function fresh(
  setup: KeySetup = keySetup(),
): Promise<{ readonly faux: FauxProviderHandle; readonly harness: Harness }> {
  const harness = await openKey(new MemoryStorage(), setup);
  opened = harness;
  return { faux: setup.faux, harness };
}

const alternate = { provider: "faux", modelId: "faux-2" } as const;
const tertiary = { provider: "faux", modelId: "faux-3" } as const;
const unauthenticated = { provider: "groq", modelId: "openai/gpt-oss-20b" } as const;

/** A setup whose faux provider serves the models the role tests pick between. */
function roleSetup(): KeySetup {
  return keySetup(
    fauxProvider({
      models: [
        { id: "faux-1" },
        { id: "faux-2", reasoning: true },
        { id: "faux-3", reasoning: true },
      ],
    }),
  );
}

/** The role setup with groq registered but unconfigured, as a host that has not logged in. */
function unauthenticatedSetup(): KeySetup {
  const setup = roleSetup();
  setup.models.setProvider(groqProvider());
  return setup;
}

async function setSubagent(harness: Harness, selection: ModelSelection): Promise<void> {
  await harness.commit(async (tx) => {
    (await tx.doc(ModelPreferencesDoc)).subagent = selection;
  }, context);
}

/** The section values a conversation's transcript renders, replayed in order. */
function shownSections(records: readonly EntryRecord[]): Record<string, string> {
  const shown: Record<string, string> = {};
  for (const entry of records) {
    for (const message of entry.model ?? []) {
      if (message.role !== "system" || message.sections === undefined) continue;
      for (const [key, value] of Object.entries(message.sections)) {
        if (value === null) delete shown[key];
        else shown[key] = value;
      }
    }
  }
  return shown;
}

/** The child a delegation made for a role, by the instructions that role runs with. */
async function childFor(harness: Harness, instructions: string) {
  for (const child of await childConversations(harness)) {
    const agent = await harness.snapshot(AgentDoc, child.id, context);
    if (agent?.instructions !== instructions) continue;
    return { child, agent };
  }
  throw new Error(`no child with instructions: ${instructions}`);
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
function delegate(name: string, prompt = `task for ${name}`, model?: string): AssistantMessage {
  return fauxAssistantMessage(
    fauxToolCall(
      "delegate",
      {
        role: "worker",
        description: name,
        name,
        prompt,
        ...(model === undefined ? {} : { model }),
      },
      { id: `call-${name}` },
    ),
    { stopReason: "toolUse" },
  );
}

describe("foreground children", () => {
  it.each<{ args: JsonObject; field: string; reason: string }>([
    { args: { role: "worker", name: "a" }, field: "description", reason: "missing description" },
    {
      args: { role: "researcher", description: "Read the code" },
      field: "name",
      reason: "missing name",
    },
    {
      args: { role: "worker", description: "Do the work", name: "Not a slug" },
      field: "name",
      reason: "invalid name",
    },
    { args: { description: "Do the work", name: "a" }, field: "role", reason: "missing role" },
    {
      args: { role: "root", description: "Do the work", name: "a" },
      field: "role",
      reason: "invalid role",
    },
  ])("rejects a $reason before starting a child", async ({ args, field }) => {
    const { faux, harness } = await fresh();
    resetGit();
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("delegate", { ...args, prompt: "do the work" }), {
        stopReason: "toolUse",
      }),
      turn("reported the invalid arguments"),
    ]);

    const { conversation } = await completed(harness, "kick off");
    const result = (await entries(harness, conversation)).find(
      (entry) => entry.kind === "pi.tool-result",
    )?.model?.[0];
    expect(result).toMatchObject({ role: "toolResult", isError: true });
    expect(JSON.stringify(result)).toContain(field);
    expect(await childConversations(harness)).toEqual([]);
    expect(gitCalls().filter(([verb]) => verb === "worktree")).toEqual([]);
  });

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
    const childTranscript = await entries(harness, children[0].id);
    expect(JSON.stringify(childTranscript)).toContain("worker report");
    expect(shownSections(transcript).recall).toContain(`is ${parentId}.`);
    expect(shownSections(childTranscript).recall).toContain(`is ${children[0].id}.`);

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
              fauxToolCall("delegate", {
                role: "worker",
                description: "Implement a",
                name: "a",
                prompt: "task for a",
              }),
              fauxToolCall("delegate", {
                role: "worker",
                description: "Implement b",
                name: "b",
                prompt: "task for b",
              }),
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

  it("offers one delegation tool to the root and returns named research findings without a worktree", async () => {
    const { faux, harness } = await fresh();
    resetGit();
    const parent: FauxResponseStep = (request) =>
      request.messages.at(-1)?.role === "toolResult"
        ? turn("integrated findings")
        : fauxAssistantMessage(
            fauxToolCall("delegate", {
              role: "researcher",
              description: "Investigate authentication",
              name: "auth-review",
              prompt: "investigate auth",
            }),
            { stopReason: "toolUse" },
          );
    const step = route(parent, { "investigate auth": turn("RESEARCH-FINDINGS") });
    faux.setResponses([step, step, step]);

    const { conversation: parentId } = await completed(harness, "kick off");
    const transcript = await entries(harness, parentId);

    expect(transcript.find((entry) => entry.kind === "pi.tool-result")?.model?.[0]).toMatchObject({
      role: "toolResult",
      isError: false,
      content: [{ type: "text", text: "Researcher auth-review finished.\n\nRESEARCH-FINDINGS" }],
    });
    expect(JSON.stringify(transcript)).toContain("integrated findings");
    expect(JSON.stringify(transcript)).not.toContain("<worker");
    expect(gitCalls().filter(([verb]) => verb === "worktree" || verb === "for-each-ref")).toEqual(
      [],
    );
    const children = await childConversations(harness);
    expect(children).toHaveLength(1);
    const delegationTools = (records: readonly EntryRecord[]) =>
      records
        .flatMap((entry) => entry.model ?? [])
        .flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []) : []))
        .map(({ name }) => name)
        .filter((name) => name.startsWith("delegate"));
    expect(delegationTools(transcript)).toEqual(["delegate"]);
    expect(delegationTools(await entries(harness, children[0].id))).toEqual([]);
  });
});

describe("delegation models", () => {
  it("uses the shared default for both roles even with an empty shortlist", async () => {
    const { faux, harness } = await fresh(roleSetup());
    await setSubagent(harness, { scope: [], default: alternate });

    const parent: FauxResponseStep = (request) =>
      request.messages.at(-1)?.role === "toolResult"
        ? turn("integrated both")
        : fauxAssistantMessage(
            [
              fauxToolCall("delegate", {
                role: "worker",
                description: "Implement a",
                name: "a",
                prompt: "task for a",
              }),
              fauxToolCall("delegate", {
                role: "researcher",
                description: "Investigate authentication",
                name: "auth-review",
                prompt: "investigate auth",
              }),
            ],
            { stopReason: "toolUse" },
          );
    const step = route(parent, {
      "task for a": turn("worker report"),
      "investigate auth": turn("research findings"),
    });
    faux.setResponses([step, step, step, step]);

    const { conversation } = await completed(harness, "kick off");
    const worker = await childFor(harness, WORKER_INSTRUCTIONS);
    const researcher = await childFor(harness, RESEARCHER_INSTRUCTIONS);

    expect(worker.agent?.model).toEqual(alternate);
    expect(researcher.agent?.model).toEqual(alternate);
    expect(JSON.stringify(await entries(harness, conversation))).toContain("worker report");
    expect(JSON.stringify(await entries(harness, conversation))).toContain("research findings");
  });

  it("allows both roles to override the default from the same shortlist", async () => {
    const { faux, harness } = await fresh(roleSetup());
    await setSubagent(harness, { scope: [alternate, tertiary] });

    const parent: FauxResponseStep = (request) =>
      request.messages.at(-1)?.role === "toolResult"
        ? turn("integrated both")
        : fauxAssistantMessage(
            [
              fauxToolCall("delegate", {
                role: "worker",
                description: "Implement a",
                name: "a",
                prompt: "task for a",
                model: "faux/faux-2",
              }),
              fauxToolCall("delegate", {
                role: "researcher",
                description: "Investigate authentication",
                name: "auth-review",
                prompt: "investigate auth",
                model: "faux/faux-3",
              }),
            ],
            { stopReason: "toolUse" },
          );
    const step = route(parent, {
      "task for a": turn("worker report"),
      "investigate auth": turn("research findings"),
    });
    faux.setResponses([step, step, step, step]);

    await completed(harness, "kick off");
    const worker = await childFor(harness, WORKER_INSTRUCTIONS);
    const researcher = await childFor(harness, RESEARCHER_INSTRUCTIONS);

    expect(worker.agent?.model).toEqual(alternate);
    expect(researcher.agent?.model).toEqual(tertiary);
  });

  it("refuses an unauthenticated shared default before creating either child", async () => {
    const { faux, harness } = await fresh(unauthenticatedSetup());
    await setSubagent(harness, { scope: [unauthenticated], default: unauthenticated });
    resetGit();

    const parent: FauxResponseStep = (request) =>
      request.messages.at(-1)?.role === "toolResult"
        ? turn("continued after the unavailable model")
        : fauxAssistantMessage(
            [
              fauxToolCall("delegate", {
                role: "worker",
                description: "Implement a",
                name: "a",
                prompt: "task for a",
              }),
              fauxToolCall("delegate", {
                role: "researcher",
                description: "Investigate authentication",
                name: "auth-review",
                prompt: "investigate auth",
              }),
            ],
            { stopReason: "toolUse" },
          );
    const step = route(parent, {});
    faux.setResponses([step, step]);

    const { conversation } = await completed(harness, "kick off");
    const transcript = await entries(harness, conversation);
    const failures = transcript
      .flatMap((entry) => entry.model ?? [])
      .filter((message) => message.role === "toolResult" && message.isError);

    expect(failures).toHaveLength(2);
    for (const failure of failures)
      expect(JSON.stringify(failure)).toContain("no model for subagent: set one with /model");
    expect(JSON.stringify(transcript)).toContain("continued after the unavailable model");
    expect(await childConversations(harness)).toEqual([]);
    expect(gitCalls().filter(([verb]) => verb === "worktree" || verb === "for-each-ref")).toEqual(
      [],
    );
  });

  it("refuses an explicitly selected unauthenticated model before cutting a worktree", async () => {
    const { faux, harness } = await fresh(unauthenticatedSetup());
    await setSubagent(harness, { scope: [MODEL, unauthenticated], default: MODEL });
    resetGit();

    const parent: FauxResponseStep = (request) =>
      request.messages.at(-1)?.role === "toolResult"
        ? turn("recovered from the unavailable model")
        : delegate("a", "task for a", "groq/openai/gpt-oss-20b");
    const step = route(parent, {});
    faux.setResponses([step, step]);

    const { conversation } = await completed(harness, "kick off");
    const transcript = await entries(harness, conversation);
    const rejected = transcript.find((entry) => entry.kind === "pi.tool-result")?.model?.[0];

    expect(rejected).toMatchObject({ role: "toolResult", isError: true });
    expect(JSON.stringify(rejected)).toContain(
      "subagent: groq/openai/gpt-oss-20b is not in the model scope",
    );
    expect(JSON.stringify(transcript)).toContain("recovered from the unavailable model");
    expect(await childConversations(harness)).toEqual([]);
    expect(gitCalls().filter(([verb]) => verb === "worktree" || verb === "for-each-ref")).toEqual(
      [],
    );
  });

  it("keeps the worker selection resolved before checkout setup", async () => {
    const setup = roleSetup();
    const opened = await fresh(setup);
    const { faux, harness } = opened;
    await setSubagent(harness, { scope: [MODEL, alternate], default: MODEL });
    const duringCheckout: Git = async (args, cwd) => {
      if (args[0] === "worktree" && args[1] === "add")
        await harness.commit(async (tx) => {
          (await tx.doc(ModelPreferencesDoc)).subagent = { scope: [tertiary], default: tertiary };
        }, context);
      return fakeGit(args, cwd);
    };
    setup.registry.install(keySystem(duringCheckout, setup.models));
    resetGit();

    const parent: FauxResponseStep = (request) =>
      request.messages.at(-1)?.role === "toolResult"
        ? turn("integrated")
        : delegate("a", "task for a");
    const step = route(parent, { "task for a": turn("worker report") });
    // The model settings change re-renders the root prompt while its worker is being set up.
    const answer: FauxResponseStep = (request, options, state, model) =>
      request.messages.at(-1)?.role === "system"
        ? fauxAssistantMessage("model settings changed")
        : step(request, options, state, model);
    faux.setResponses([answer, answer, answer, answer]);

    await completed(harness, "kick off");
    const worker = await childFor(harness, WORKER_INSTRUCTIONS);

    expect(worker.agent?.model).toEqual(MODEL);
    expect(await harness.snapshot(ModelPreferencesDoc, context)).toMatchObject({
      subagent: { scope: [tertiary], default: tertiary },
    });
  });

  it("rejects a model outside the subagent shortlist before creating a worktree", async () => {
    const { faux, harness } = await fresh(roleSetup());
    await setSubagent(harness, { scope: [MODEL], default: MODEL });
    resetGit();

    const parent: FauxResponseStep = (request) =>
      request.messages.at(-1)?.role === "toolResult"
        ? turn("recovered from the rejection")
        : delegate("a", "task for a", "faux/faux-2");
    const step = route(parent, {});
    faux.setResponses([step, step]);

    const { conversation } = await completed(harness, "kick off");
    const rejected = (await entries(harness, conversation)).find(
      (entry) => entry.kind === "pi.tool-result",
    )?.model?.[0];

    expect(rejected).toMatchObject({ role: "toolResult", isError: true });
    expect(JSON.stringify(rejected)).toContain("subagent");
    expect(JSON.stringify(rejected)).toContain("faux/faux-2");
    expect(JSON.stringify(await entries(harness, conversation))).toContain(
      "recovered from the rejection",
    );
    expect(await childConversations(harness)).toEqual([]);
    expect(gitCalls().filter(([verb]) => verb === "worktree" || verb === "for-each-ref")).toEqual(
      [],
    );
  });

  it("a missing default fails only its delegation, leaving the root running", async () => {
    const { faux, harness } = await fresh();
    await setSubagent(harness, { scope: [MODEL] });

    const parent: FauxResponseStep = (request) =>
      request.messages.at(-1)?.role === "toolResult"
        ? turn("continued without the worker")
        : fauxAssistantMessage(
            [
              fauxToolCall("delegate", {
                role: "worker",
                description: "Implement a",
                name: "a",
                prompt: "task for a",
              }),
              fauxToolCall("delegate", {
                role: "researcher",
                description: "Investigate authentication",
                name: "auth-review",
                prompt: "investigate auth",
                model: "faux/faux-1",
              }),
            ],
            { stopReason: "toolUse" },
          );
    const step = route(parent, { "investigate auth": turn("research findings") });
    faux.setResponses([step, step, step, step]);

    const { conversation } = await completed(harness, "kick off");
    const rejected = (await entries(harness, conversation))
      .flatMap((entry) => entry.model ?? [])
      .find((message) => message.role === "toolResult" && message.isError);

    expect(JSON.stringify(rejected)).toContain("no model for subagent");
    const children = await childConversations(harness);
    expect(children).toHaveLength(1);
    expect((await harness.snapshot(AgentDoc, children[0].id, context))?.instructions).toBe(
      RESEARCHER_INSTRUCTIONS,
    );
    expect(JSON.stringify(await entries(harness, conversation))).toContain("research findings");
    expect(JSON.stringify(await entries(harness, conversation))).toContain(
      "continued without the worker",
    );
  });

  it("shows one shared model configuration and updates it before the next request", async () => {
    const { faux, harness } = await fresh(roleSetup());
    faux.setResponses([
      fauxAssistantMessage("first answer"),
      fauxAssistantMessage("second answer"),
    ]);

    const { submission, conversation } = await run(harness, "first");
    expect((await submission.wait(context)).status).toBe("done");
    let shown = shownSections(await entries(harness, conversation)).delegation_models ?? "";
    expect(shown).toContain(
      "Omit model to use the subagent default; specify model only when another scoped model better fits the task.",
    );
    expect(shown).toContain("subagent: faux/faux-1 (default faux/faux-1)");

    await setSubagent(harness, { scope: [MODEL, alternate], default: alternate });

    const handle = await harness.conversation(conversation, context);
    if (handle === undefined) throw new Error(`no conversation #${conversation}`);
    const second = await handle.submit({ type: "input", content: "second" }, context);
    harness.resume();
    expect((await second.wait(context)).status).toBe("done");

    shown = shownSections(await entries(harness, conversation)).delegation_models ?? "";
    expect(shown).toContain("subagent: faux/faux-1, faux/faux-2 (default faux/faux-2)");
    expect(shown).not.toMatch(/(?:worker|researcher):/);
  });

  it("advertises only the available shortlist and default as the catalog changes", async () => {
    const setup = roleSetup();
    const { faux, harness } = await fresh(setup);
    let connected = true;
    setup.models.setProvider({
      ...faux.provider,
      filterModels: (models) =>
        connected ? models : models.filter(({ id }) => id !== alternate.modelId),
    });
    await setSubagent(harness, { scope: [MODEL, alternate, tertiary], default: alternate });
    faux.setResponses(Array.from({ length: 3 }, () => fauxAssistantMessage("answer")));

    const { submission, conversation } = await run(harness, "first");
    expect((await submission.wait(context)).status).toBe("done");
    const handle = await harness.conversation(conversation, context);
    if (handle === undefined) throw new Error(`no conversation #${conversation}`);
    const shown = async () => shownSections(await entries(harness, conversation)).delegation_models;
    const available = "subagent: faux/faux-1, faux/faux-2, faux/faux-3 (default faux/faux-2)";
    expect(await shown()).toContain(available);

    connected = false;
    const second = await handle.submit({ type: "input", content: "second" }, context);
    expect((await second.wait(context)).status).toBe("done");
    expect(await shown()).toContain(
      "No subagent default is available; specify a model from the shortlist.",
    );
    expect(await shown()).toContain("subagent: faux/faux-1, faux/faux-3 (default (unset))");
    expect(await shown()).not.toContain("faux/faux-2");

    connected = true;
    const third = await handle.submit({ type: "input", content: "third" }, context);
    expect((await third.wait(context)).status).toBe("done");
    expect(await shown()).toContain(available);
  });
});
