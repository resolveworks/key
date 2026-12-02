import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, FauxProviderHandle, FauxResponseStep } from "@earendil-works/pi-ai";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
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
import { type Role, type RoleModel, RoleModelsDoc } from "../src/models.ts";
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
  const models = createModels();
  models.setProvider(setup.faux.provider);
  models.setProvider(groqProvider());
  return { ...setup, models };
}

async function setRole(harness: Harness, role: Role, selection: RoleModel): Promise<void> {
  await harness.commit(async (tx) => {
    (await tx.doc(RoleModelsDoc))[role] = selection;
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
      "delegate_implementation",
      { description: name, name, prompt, ...(model === undefined ? {} : { model }) },
      { id: `call-${name}` },
    ),
    { stopReason: "toolUse" },
  );
}

describe("foreground children", () => {
  it.each(["delegate_implementation", "delegate_research"])(
    "%s requires a description before starting a child",
    async (tool) => {
      const { faux, harness } = await fresh();
      resetGit();
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall(tool, { name: "a", prompt: "do the work" }), {
          stopReason: "toolUse",
        }),
        turn("reported the missing description"),
      ]);

      const { conversation } = await completed(harness, "kick off");
      const result = (await entries(harness, conversation)).find(
        (entry) => entry.kind === "pi.tool-result",
      )?.model?.[0];
      expect(result).toMatchObject({ role: "toolResult", isError: true });
      expect(JSON.stringify(result)).toContain("description");
      expect(await childConversations(harness)).toEqual([]);
      expect(gitCalls().filter(([verb]) => verb === "worktree")).toEqual([]);
    },
  );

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
              fauxToolCall("delegate_implementation", {
                description: "Implement a",
                name: "a",
                prompt: "task for a",
              }),
              fauxToolCall("delegate_implementation", {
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

  it("returns research findings without a worktree", async () => {
    const { faux, harness } = await fresh();
    resetGit();
    const parent: FauxResponseStep = (request) =>
      request.messages.at(-1)?.role === "toolResult"
        ? turn("integrated findings")
        : fauxAssistantMessage(
            fauxToolCall("delegate_research", {
              description: "Investigate authentication",
              prompt: "investigate auth",
            }),
            { stopReason: "toolUse" },
          );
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

describe("delegation models", () => {
  it("uses each role's default independently of its shortlist", async () => {
    const { faux, harness } = await fresh(roleSetup());
    await setRole(harness, "worker", { scope: [], default: alternate });
    await setRole(harness, "researcher", { scope: [MODEL], default: tertiary });

    const parent: FauxResponseStep = (request) =>
      request.messages.at(-1)?.role === "toolResult"
        ? turn("integrated both")
        : fauxAssistantMessage(
            [
              fauxToolCall("delegate_implementation", {
                description: "Implement a",
                name: "a",
                prompt: "task for a",
              }),
              fauxToolCall("delegate_research", {
                description: "Investigate authentication",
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
    expect(researcher.agent?.model).toEqual(tertiary);
    expect(JSON.stringify(await entries(harness, conversation))).toContain("worker report");
    expect(JSON.stringify(await entries(harness, conversation))).toContain("research findings");
  });

  it("uses an explicit scoped model without requiring a default", async () => {
    const { faux, harness } = await fresh(roleSetup());
    await setRole(harness, "worker", { scope: [MODEL, alternate] });
    await setRole(harness, "researcher", { scope: [alternate, tertiary] });

    const parent: FauxResponseStep = (request) =>
      request.messages.at(-1)?.role === "toolResult"
        ? turn("integrated both")
        : fauxAssistantMessage(
            [
              fauxToolCall("delegate_implementation", {
                description: "Implement a",
                name: "a",
                prompt: "task for a",
                model: "faux/faux-2",
              }),
              fauxToolCall("delegate_research", {
                description: "Investigate authentication",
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

  it("refuses registered but unauthenticated role defaults before creating a child", async () => {
    const { faux, harness } = await fresh(unauthenticatedSetup());
    await setRole(harness, "worker", { scope: [unauthenticated], default: unauthenticated });
    await setRole(harness, "researcher", { scope: [unauthenticated], default: unauthenticated });
    resetGit();

    const parent: FauxResponseStep = (request) =>
      request.messages.at(-1)?.role === "toolResult"
        ? turn("continued after the unavailable roles")
        : fauxAssistantMessage(
            [
              fauxToolCall("delegate_implementation", {
                description: "Implement a",
                name: "a",
                prompt: "task for a",
              }),
              fauxToolCall("delegate_research", {
                description: "Investigate authentication",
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
    const failed = JSON.stringify(failures);

    expect(failures).toHaveLength(2);
    expect(failed).toContain("worker: model groq/openai/gpt-oss-20b is not available");
    expect(failed).toContain("researcher: model groq/openai/gpt-oss-20b is not available");
    expect(JSON.stringify(transcript)).toContain("continued after the unavailable roles");
    expect(await childConversations(harness)).toEqual([]);
    expect(gitCalls().filter(([verb]) => verb === "worktree" || verb === "for-each-ref")).toEqual(
      [],
    );
  });

  it("refuses an explicitly selected unauthenticated model before cutting a worktree", async () => {
    const { faux, harness } = await fresh(unauthenticatedSetup());
    await setRole(harness, "worker", { scope: [MODEL, unauthenticated], default: MODEL });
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
      "worker: model groq/openai/gpt-oss-20b is not available",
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
    await setRole(harness, "worker", { scope: [MODEL, alternate], default: MODEL });
    const duringCheckout: Git = async (args, cwd) => {
      if (args[0] === "worktree" && args[1] === "add")
        await harness.commit(async (tx) => {
          (await tx.doc(RoleModelsDoc)).worker = { scope: [tertiary], default: tertiary };
        }, context);
      return fakeGit(args, cwd);
    };
    setup.registry.install(keySystem(duringCheckout));
    resetGit();

    const parent: FauxResponseStep = (request) =>
      request.messages.at(-1)?.role === "toolResult"
        ? turn("integrated")
        : delegate("a", "task for a");
    const step = route(parent, { "task for a": turn("worker report") });
    // The role change re-renders the root prompt while its worker is being set up.
    const answer: FauxResponseStep = (request, options, state, model) =>
      request.messages.at(-1)?.role === "system"
        ? fauxAssistantMessage("role changed")
        : step(request, options, state, model);
    faux.setResponses([answer, answer, answer, answer]);

    await completed(harness, "kick off");
    const worker = await childFor(harness, WORKER_INSTRUCTIONS);

    expect(worker.agent?.model).toEqual(MODEL);
    expect(await harness.snapshot(RoleModelsDoc, context)).toMatchObject({
      worker: { scope: [tertiary], default: tertiary },
    });
  });

  it("rejects a model outside the role's scope before creating a worktree", async () => {
    const { faux, harness } = await fresh(roleSetup());
    await setRole(harness, "worker", { scope: [MODEL], default: MODEL });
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
    expect(JSON.stringify(rejected)).toContain("worker");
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
    await setRole(harness, "worker", { scope: [MODEL] });

    const parent: FauxResponseStep = (request) =>
      request.messages.at(-1)?.role === "toolResult"
        ? turn("continued without the worker")
        : fauxAssistantMessage(
            [
              fauxToolCall("delegate_implementation", {
                description: "Implement a",
                name: "a",
                prompt: "task for a",
              }),
              fauxToolCall("delegate_research", {
                description: "Investigate authentication",
                prompt: "investigate auth",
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

    expect(JSON.stringify(rejected)).toContain("no model for role worker");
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

  it("shows both roles and updates them before the next request", async () => {
    const { faux, harness } = await fresh();
    faux.setResponses([
      fauxAssistantMessage("first answer"),
      fauxAssistantMessage("second answer"),
    ]);

    const { submission, conversation } = await run(harness, "first");
    expect((await submission.wait(context)).status).toBe("done");
    let shown = shownSections(await entries(harness, conversation)).delegation_models ?? "";
    expect(shown).toContain(
      "Omit model to use the role default; specify model only when another scoped model better fits the task.",
    );
    expect(shown).toContain("worker: faux/faux-1 (default faux/faux-1)");
    expect(shown).toContain("researcher: faux/faux-1 (default faux/faux-1)");

    await setRole(harness, "worker", { scope: [MODEL, alternate], default: alternate });
    await harness.commit(async (tx) => {
      (await tx.doc(RoleModelsDoc)).researcher = { scope: [] };
    }, context);

    const handle = await harness.conversation(conversation, context);
    if (handle === undefined) throw new Error(`no conversation #${conversation}`);
    const second = await handle.submit({ type: "input", content: "second" }, context);
    harness.resume();
    expect((await second.wait(context)).status).toBe("done");

    shown = shownSections(await entries(harness, conversation)).delegation_models ?? "";
    expect(shown).toContain("worker: faux/faux-1, faux/faux-2 (default faux/faux-2)");
    expect(shown).toContain("researcher: (none) (default (unset))");
    expect(shown).not.toContain("researcher: faux/faux-1");
  });
});
