import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { appendText } from "@earendil-works/chord/delta";
import {
  contentText,
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type JsonObject,
  type MutableModels,
} from "@earendil-works/pi-ai";
import {
  type AgentState,
  type ConversationView,
  type EntryRecord,
  LiveDoc,
  type ModelRef,
} from "@earendil-works/pi-durable";
import { compile } from "@earendil-works/pi-schema";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { api } from "../src/api.ts";
import { dataDir } from "../src/config.ts";
import type { Stats } from "../src/footer.ts";
import type { Host, Summary } from "../src/host.ts";
import type { LoginEvent, ProviderInfo } from "../src/login.ts";
import {
  type ModelInfo,
  type ModelSelections,
  type ModelTarget,
  type ScopeEdit,
  scopeEdit,
} from "../src/models.ts";
import { AGENT_INSTRUCTIONS, RESEARCHER_INSTRUCTIONS, WORKER_INSTRUCTIONS } from "../src/system.ts";
import { type TranscriptDelta, TranscriptSnapshot } from "../src/transcript-wire.ts";
import {
  hostSetup,
  openHost,
  ReopenableStorage,
  requestText,
  route,
  turn,
  unanswered,
  usage,
} from "./harness.ts";
import {
  CaptureStream,
  Frames,
  fixtures,
  present,
  TranscriptStream,
  transcriptFrames,
  transcriptHost,
} from "./transcript-host.ts";

// Worker checkouts are fake; the sandbox's synchronous git probe must use the same fake.
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFileSync: (await import("./git.ts")).fakeExecFileSync,
}));

const allTitled = (frame: readonly Summary[], count: number): boolean =>
  frame.length === count && frame.every(({ title }) => title !== "");

const flash: ModelRef = { provider: "deepseek", modelId: "deepseek-flash" };
const chat: ModelRef = { provider: "deepseek", modelId: "deepseek-chat" };
const plain: ModelRef = { provider: "deepseek", modelId: "deepseek-plain" };

describe("host", () => {
  let host: Host;
  let cwd: string;
  let models: MutableModels;
  let faux: ReturnType<typeof fauxProvider>;
  let app: ReturnType<typeof api>;

  beforeEach(async () => {
    cwd = mkdtempSync(join(tmpdir(), "key-host-"));
    // The fake provider serves the models the tests select.
    faux = fauxProvider({
      provider: "deepseek",
      models: [
        { id: "deepseek-flash", reasoning: true },
        { id: "deepseek-chat", reasoning: true },
        { id: "deepseek-plain", reasoning: false },
      ],
    });
    const setup = hostSetup(faux);
    models = setup.models;
    host = await openHost(setup);
    host.resume();
    // In-process: `app.request()` answers without a port, exactly as `hono request` drives it.
    app = host.app;
  });

  afterEach(async () => {
    await host.close();
  });

  test("the root lists the routes", async () => {
    const response = await app.request("/");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/plain");
    const body = await response.text();
    const routes = body.split("\n").map((line) => line.trim().split(/\s+/).slice(0, 2).join(" "));
    expect(routes).toContain("GET /api/conversations");
    expect(routes).toContain("POST /api/conversations");
    expect(routes).not.toContain("POST /api/run");
    expect(routes).toContain("POST /api/conversations/:id/thinking");
    expect(routes).not.toContain("POST /api/cwd");
  });

  test("an unknown path is not found, including the removed run endpoint", async () => {
    const response = await app.request("/nothing/here");
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("not found");
    expect((await app.request("/api/run", { method: "POST" })).status).toBe(404);
  });

  test("an unknown transcript is not found", async () => {
    const response = await app.request("/api/conversations/999999");
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("no such conversation");
  });

  test("starting in a missing directory or a file fails without creating a conversation", async () => {
    const run = (cwd: string) =>
      app.request("/api/conversations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "hello", cwd }),
      });

    const missing = await run(join(cwd, "missing"));
    expect(missing.status).toBe(500);
    expect(await missing.text()).toContain("ENOENT");

    const file = join(cwd, "file");
    writeFileSync(file, "");
    const notDirectory = await run(file);
    expect(notDirectory.status).toBe(500);
    expect(await notDirectory.text()).toBe(`Error: not a directory: ${file}`);
    expect(host.summaries).toEqual([]);
  });

  test("the host lists the available catalog and the effective model selections", async () => {
    const { selections, models } = await getModels();
    expect(selections).toEqual({
      root: { scope: [flash], default: flash },
      subagent: { scope: [flash], default: flash },
    });
    // groq is registered but unconfigured, so none of its catalog is offered.
    expect(models.map(({ provider, id }) => `${provider}/${id}`)).toEqual([
      "deepseek/deepseek-flash",
      "deepseek/deepseek-chat",
      "deepseek/deepseek-plain",
    ]);
    expect(models.map(({ thinkingLevels }) => thinkingLevels)).toEqual([
      ["off", "minimal", "low", "medium", "high"],
      ["off", "minimal", "low", "medium", "high"],
      ["off"],
    ]);
  });

  test("each role has an independent thinking default, high until /thinking-defaults sets it", async () => {
    expect(await (await app.request("/api/thinking")).json()).toEqual({
      defaults: { root: "high", worker: "high", researcher: "high" },
    });
    expect((await setThinking("root", "low")).status).toBe(202);
    expect((await setThinking("worker", "minimal")).status).toBe(202);
    expect((await setThinking("researcher", "medium")).status).toBe(202);
    expect(await (await app.request("/api/thinking")).json()).toEqual({
      defaults: { root: "low", worker: "minimal", researcher: "medium" },
    });
  });

  test("the catalog previews the same thinking level a fresh conversation starts on", async () => {
    for (const level of ["low", "xhigh"] as const) {
      await setThinking("root", level);
      const { models } = await host.modelSettings();
      expect(models.map(({ thinkingLevel }) => thinkingLevel)).toEqual([
        level === "low" ? "low" : "high",
        level === "low" ? "low" : "high",
        "off",
      ]);
      for (const model of models) {
        faux.setResponses([fauxAssistantMessage("hello")]);
        const { conversation: id, thinkingLevel } = await host.createConversation({
          cwd,
          prompt: "hello",
          model: { provider: model.provider, modelId: model.id },
        });
        expect(thinkingLevel).toBe(model.thinkingLevel);
        expect((await agentOf(id))?.thinkingLevel).toBe(model.thinkingLevel);
        await answered(id, "hello");
      }
    }
  });

  test("an unknown thinking level is rejected", async () => {
    const response = await setThinking("root", "loud");
    expect(response.status).toBe(500);
    expect(await response.text()).toContain("/level");
  });

  test("the host lists the providers and the methods /login can start", async () => {
    const body = (await (await app.request("/api/providers")).json()) as readonly ProviderInfo[];
    expect(body.find((provider) => provider.id === "groq")).toMatchObject({
      id: "groq",
      name: "Groq",
      apiKey: { login: true },
    });
  });

  test("a login takes the provider's prompt and stores what it answered", async () => {
    const start = await app.request("/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "groq", type: "api_key" }),
    });
    expect(start.status).toBe(202);

    const stream = await app.request("/api/login");
    expect(stream.headers.get("content-type")).toBe("text/event-stream");
    const frames = new Frames(stream.body as ReadableStream<Uint8Array>);
    const prompt = await frames.until<LoginEvent>((event) => event.kind === "prompt");
    if (prompt.kind !== "prompt") throw new Error("expected a login prompt");
    expect(prompt.prompt).toMatchObject({ type: "secret" });

    const answer = await app.request("/api/login/respond", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: prompt.id, value: "gsk-test" }),
    });
    expect(answer.status).toBe(202);
    expect(await frames.until<LoginEvent>((event) => event.kind === "done")).toMatchObject({
      kind: "done",
      provider: "groq",
      type: "api_key",
    });
    await frames.close();

    const providers = (await (
      await app.request("/api/providers")
    ).json()) as readonly ProviderInfo[];
    expect(providers.find((provider) => provider.id === "groq")?.status).toMatchObject({
      type: "api_key",
      source: "stored credential",
    });

    // Configuring the provider adds its models to `/model`.
    const { models } = await getModels();
    expect(models.map(({ provider, id }) => `${provider}/${id}`)).toContain(
      "groq/openai/gpt-oss-20b",
    );
  });

  test("both children share the subagent model default and shortlist but keep their thinking roles", async () => {
    expect((await setModels("root", [plain], flash)).status).toBe(202);
    expect((await setModels("subagent", [chat, flash], chat)).status).toBe(202);
    expect((await setThinking("root", "low")).status).toBe(202);
    expect((await setThinking("worker", "minimal")).status).toBe(202);
    expect((await setThinking("researcher", "medium")).status).toBe(202);

    const delegated = fauxAssistantMessage(
      [
        fauxToolCall("delegate", {
          role: "worker",
          description: "a",
          name: "a",
          prompt: "task for a",
        }),
        fauxToolCall("delegate", {
          role: "researcher",
          description: "look into b",
          name: "b",
          prompt: "look into b",
        }),
        fauxText("I delegated both."),
      ],
      { stopReason: "toolUse" },
    );
    const answer = route(turn("summed"), {
      "task for a": turn("a answers"),
      "look into b": turn("research answers"),
    });
    faux.setResponses([delegated, answer, answer, answer]);
    const list = await openList();
    const root = await runId("kick off");
    const listed = await list.until((frame: readonly Summary[]) => allTitled(frame, 3));
    await list.close();
    await answered(root, "summed");

    expect(await conversationModelsOf(root)).toEqual({ role: "root", model: flash });
    expect((await agentOf(root))?.thinkingLevel).toBe("low");
    for (const [title, role, thinkingLevel] of [
      ["a", "worker", "minimal"],
      ["look into b", "researcher", "medium"],
    ] as const) {
      const child = idOf(listed, title);
      expect(await conversationModelsOf(child)).toEqual({ role, model: chat });
      expect((await agentOf(child))?.thinkingLevel).toBe(thinkingLevel);
      expect(await (await cycleModel(child, "forward")).json()).toEqual({
        model: flash,
        thinkingLevel,
      });
      expect(await conversationModelsOf(child)).toEqual({ role, model: flash });
      expect((await agentOf(child))?.thinkingLevel).toBe(thinkingLevel);
    }
    expect((await getModels()).selections.subagent).toEqual({
      scope: [chat, flash],
      default: chat,
    });
  });

  test("a root and its child run with their own instructions", async () => {
    const answer = route(turn("summed"), { "task for a": turn("a answers") });
    faux.setResponses([turn("I delegated a.", ["a"]), answer, answer]);
    const list = await openList();
    await runId("kick off");
    const listed = await list.until((frame: readonly Summary[]) => allTitled(frame, 2));
    await list.close();

    const root = idOf(listed, "kick off");
    const child = idOf(listed, "a");
    expect((await agentOf(root))?.instructions).toBe(AGENT_INSTRUCTIONS);
    expect((await agentOf(child))?.instructions).toBe(WORKER_INSTRUCTIONS);

    const rendered = (records: readonly EntryRecord[]): string =>
      records
        .flatMap((entry) => entry.model ?? [])
        .flatMap((message) => {
          if (message.role !== "system") return [];
          const instructions = message.sections?.instructions;
          return typeof instructions === "string" ? [instructions] : [];
        })
        .join("\n");
    expect(rendered(await answered(root, "summed"))).toContain(AGENT_INSTRUCTIONS.trim());
    expect(rendered(await answered(child, "a answers"))).toContain(WORKER_INSTRUCTIONS.trim());
  });

  test("the thinking defaults are clamped to each conversation's model", async () => {
    expect((await setThinking("root", "xhigh")).status).toBe(202);
    expect((await setThinking("worker", "xhigh")).status).toBe(202);
    await host.editModelScope("subagent", scopeEdit([flash], [plain]));
    await host.setModelDefault("subagent", plain);

    const answer = route(turn("summed"), { "task for a": turn("a answers") });
    faux.setResponses([turn("I delegated a.", ["a"]), answer, answer]);
    const list = await openList();
    await run("kick off");
    const listed = await list.until((frame: readonly Summary[]) => allTitled(frame, 2));
    await list.close();

    // The fake reasoning model supports high but not xhigh; the plain one supports only off.
    expect((await agentOf(idOf(listed, "kick off")))?.thinkingLevel).toBe("high");
    expect((await agentOf(idOf(listed, "a")))?.thinkingLevel).toBe("off");
  });

  test("without a root default a run fails loudly, while an explicit model starts without one", async () => {
    const local = await openHost(hostSetup(faux), { defaults: false });
    expect((await getModels(local.app)).selections).toEqual({});

    // A shortlist alone is not a default: only starting without an explicit model needs one.
    await local.editModelScope("root", scopeEdit([], [flash]));
    await expect(local.createConversation({ cwd, prompt: "say hello" })).rejects.toThrow(
      "no model for root: set one with /model",
    );

    // An explicit available model starts on it without needing or saving a default.
    const { conversation: explicit } = await local.createConversation({
      cwd,
      prompt: "say hello",
      model: chat,
    });
    expect(await local.conversationModels(explicit)).toEqual({ role: "root", model: chat });
    expect(await local.cycleConversationModel(explicit, "forward")).toMatchObject({ model: flash });
    expect((await getModels(local.app)).selections).toEqual({ root: { scope: [flash] } });
    await local.close();
  });

  test("switching a conversation's model never touches the saved default", async () => {
    await setModels("root", [flash], flash);
    const id = await startRun("hello");
    await answered(id, "hello");
    expect(await conversationModelsOf(id)).toEqual({ role: "root", model: flash });

    // A manual switch may leave the shortlist; it does not become the saved default.
    const switched = await switchModel(id, chat);
    expect(await switched.json()).toEqual({ model: chat, thinkingLevel: "high" });
    expect(await conversationModelsOf(id)).toEqual({ role: "root", model: chat });
    expect((await getModels()).selections.root).toEqual({ scope: [flash], default: flash });

    // A default set independently applies to the next conversation and leaves the shortlist.
    expect((await setModelDefault("root", plain)).status).toBe(202);
    expect((await getModels()).selections.root).toEqual({ scope: [flash], default: plain });
    faux.setResponses([fauxAssistantMessage("next")]);
    const next = await runId("next");
    await answered(next, "next");
    expect((await agentOf(next))?.model).toEqual(plain);
  });

  test("changing thinking updates the live transcript and next request, not the defaults", async () => {
    await setThinking("root", "medium");
    const id = await startRun("hello");
    await answered(id, "hello");
    const transcript = await openTranscript(id);
    try {
      expect(present(await transcript.next()).snapshot.view.docs["pi.agent"]).toMatchObject({
        model: flash,
        thinkingLevel: "medium",
      });
      expect((await changeThinking(id, flash, "low")).status).toBe(202);
      const { view } = await transcript.until(
        ({ view }) => view.docs["pi.agent"]?.thinkingLevel === "low",
      );
      expect(view.docs["pi.agent"]).toMatchObject({ model: flash });
    } finally {
      await transcript.close();
    }

    const next: FauxResponseStep = (_request, options) =>
      fauxAssistantMessage(`${options?.reasoning}`);
    faux.setResponses([next, next]);
    await host.continue(id, "keep going");
    await answered(id, "low");
    const fresh = await runId("new conversation");
    await answered(fresh, "medium");
    expect(await (await app.request("/api/thinking")).json()).toEqual({
      defaults: { root: "medium", worker: "high", researcher: "high" },
    });
    expect((await getModels()).selections.root).toEqual({ default: flash, scope: [flash] });
  });

  test("a conversation refuses invalid levels, unsupported levels, and stale model choices", async () => {
    const id = await startRun("hello");
    await answered(id, "hello");

    const invalid = await changeThinking(id, flash, "loud");
    expect(invalid.status).toBe(500);
    expect(await invalid.text()).toContain("/level");
    const unsupported = await changeThinking(id, flash, "xhigh");
    expect(unsupported.status).toBe(500);
    expect(await unsupported.text()).toContain(
      "deepseek/deepseek-flash does not support thinking level xhigh",
    );

    expect((await changeThinking(id, flash, "off")).status).toBe(202);
    expect((await switchModel(id, chat)).status).toBe(200);
    const stale = await changeThinking(id, flash, "low");
    expect(stale.status).toBe(500);
    expect(await stale.text()).toContain(
      "now uses deepseek/deepseek-chat, not deepseek/deepseek-flash",
    );
    expect(await agentOf(id)).toMatchObject({ model: chat, thinkingLevel: "high" });

    expect((await switchModel(id, plain)).status).toBe(200);
    expect((await changeThinking(id, plain, "low")).status).toBe(500);
    expect(await agentOf(id)).toMatchObject({ model: plain, thinkingLevel: "off" });
  });

  test("a target's scope and default are set independently, in either order", async () => {
    expect((await setModelScope("root", [flash, chat])).status).toBe(202);
    expect((await getModels()).selections.root).toEqual({ scope: [flash, chat], default: flash });

    // A default need not belong to the shortlist.
    expect((await setModelDefault("root", plain)).status).toBe(202);
    expect((await getModels()).selections.root).toEqual({ scope: [flash, chat], default: plain });

    // Clearing the shortlist leaves the default alone.
    expect((await setModelScope("root", [])).status).toBe(202);
    expect((await getModels()).selections.root).toEqual({ scope: [], default: plain });

    // The other order works too: a default before any shortlist.
    expect((await setModelScope("subagent", [])).status).toBe(202);
    expect((await setModelDefault("subagent", chat)).status).toBe(202);
    expect((await getModels()).selections.subagent).toEqual({ scope: [], default: chat });
    expect((await setModelScope("subagent", [plain, chat])).status).toBe(202);
    expect((await getModels()).selections.subagent).toEqual({
      scope: [plain, chat],
      default: chat,
    });
  });

  test("a delegated child switches on its role's thinking target without saving its model default", async () => {
    expect((await setModels("root", [flash, chat], flash)).status).toBe(202);
    expect((await setModels("subagent", [plain, chat], plain)).status).toBe(202);
    expect((await setThinking("root", "xhigh")).status).toBe(202);
    expect((await setThinking("worker", "low")).status).toBe(202);

    const answer = route(turn("summed"), { "task for a": turn("a answers") });
    faux.setResponses([turn("I delegated a.", ["a"]), answer, answer]);
    const list = await openList();
    await runId("kick off");
    const listed = await list.until((frame: readonly Summary[]) => allTitled(frame, 2));
    await list.close();
    const child = idOf(listed, "a");
    await answered(child, "a answers");
    // The plain child clamps the child target to off; a switch back to a reasoning model restores
    // that target, not the level it clamped to and not the conversation's target.
    expect((await agentOf(child))?.thinkingLevel).toBe("off");

    expect(await (await switchModel(child, chat)).json()).toEqual({
      model: chat,
      thinkingLevel: "low",
    });
    expect(await conversationModelsOf(child)).toEqual({ role: "worker", model: chat });
    expect((await agentOf(child))?.thinkingLevel).toBe("low");
    expect((await getModels()).selections.subagent).toEqual({
      scope: [plain, chat],
      default: plain,
    });

    // A child may also switch outside the shared shortlist without changing its default.
    expect((await switchModel(child, flash)).status).toBe(200);
    expect(await conversationModelsOf(child)).toEqual({ role: "worker", model: flash });
    expect((await getModels()).selections.subagent).toEqual({
      scope: [plain, chat],
      default: plain,
    });
  });

  test("cycling steps through the scope in order both ways and concurrent steps compose", async () => {
    await setModels("root", [flash, chat, plain], flash);
    const id = await startRun("hello");
    await answered(id, "hello");

    expect(await (await cycleModel(id, "backward")).json()).toEqual({
      model: plain,
      thinkingLevel: "off",
    });
    expect(await (await cycleModel(id, "forward")).json()).toEqual({
      model: flash,
      thinkingLevel: "high",
    });

    const step = async (): Promise<{ readonly model: ModelRef }> =>
      (await (await cycleModel(id, "forward")).json()) as { readonly model: ModelRef };
    const concurrent = await Promise.all([step(), step()]);
    expect(concurrent.map(({ model }) => model.modelId).sort()).toEqual([
      "deepseek-chat",
      "deepseek-plain",
    ]);
    expect(await conversationModelsOf(id)).toEqual({ role: "root", model: plain });
  });

  test("cycling reads the live shortlist and enters an outside current at either end", async () => {
    await setModels("root", [flash, chat], flash);
    const id = await startRun("hello");
    await answered(id, "hello");

    // The shortlist changed under the conversation; flash is now outside it.
    expect((await setModelScope("root", [plain, chat])).status).toBe(202);
    expect(await (await cycleModel(id, "forward")).json()).toMatchObject({ model: plain });

    // A manual switch may leave the new shortlist too; stepping backward enters at its last model.
    expect((await switchModel(id, flash)).status).toBe(200);
    expect((await setModelScope("root", [chat, plain])).status).toBe(202);
    expect(await (await cycleModel(id, "backward")).json()).toMatchObject({ model: plain });
  });

  test("unknown and unavailable models are refused, while a manual switch may leave the shortlist", async () => {
    await setModels("root", [flash], flash);
    const id = await startRun("hello");
    await answered(id, "hello");

    const unknown = await switchModel(id, { provider: "nope", modelId: "model" });
    expect(unknown.status).toBe(500);
    expect(await unknown.text()).toContain("unknown model: nope/model");

    const groq: ModelRef = { provider: "groq", modelId: "openai/gpt-oss-20b" };
    const unavailable = await switchModel(id, groq);
    expect(unavailable.status).toBe(500);
    expect(await unavailable.text()).toContain("model groq/openai/gpt-oss-20b is not available");

    // A model outside the shortlist still switches when it is available.
    expect((await switchModel(id, chat)).status).toBe(200);
    expect(await conversationModelsOf(id)).toEqual({ role: "root", model: chat });

    expect((await setModelScope("root", [{ provider: "nope", modelId: "model" }])).status).toBe(
      500,
    );
    expect((await setModelDefault("root", groq)).status).toBe(500);
    expect((await getModels()).selections.root).toEqual({ scope: [flash], default: flash });
  });

  test("a target's shortlist is unique and catalog-known, may be empty, and need not hold its default", async () => {
    await setModels("root", [flash, chat], flash);

    const duplicate = await setModelScope("root", [flash, flash]);
    expect(duplicate.status).toBe(500);
    expect(await duplicate.text()).toContain("expected unique items");

    const unknown = await setModelScope("root", [flash, { provider: "nope", modelId: "model" }]);
    expect(unknown.status).toBe(500);
    expect(await unknown.text()).toContain("unknown model: nope/model");

    expect((await setModelScope("root", [chat, flash])).status).toBe(202);
    expect((await getModels()).selections.root).toEqual({ scope: [chat, flash], default: flash });

    const knownUnavailable: ModelRef = { provider: "groq", modelId: "openai/gpt-oss-20b" };
    const unavailable = await setModelScope("root", [flash, knownUnavailable]);
    expect(unavailable.status).toBe(500);
    expect(await unavailable.text()).toContain("model groq/openai/gpt-oss-20b is not available");
    expect((await getModels()).selections.root).toEqual({ scope: [chat, flash], default: flash });

    // A cleared shortlist is valid and leaves the default in place.
    expect((await setModelScope("root", [])).status).toBe(202);
    expect((await getModels()).selections.root).toEqual({ scope: [], default: flash });
  });

  test("disconnecting a provider hides its preferences without rewriting them or existing chats", async () => {
    const other = fauxProvider({ provider: "other", models: [{ id: "model" }] });
    const preferred = { provider: "other", modelId: "model" };
    let connected = true;
    models.setProvider({
      ...other.provider,
      auth: {
        apiKey: { name: "Other", resolve: async () => (connected ? { auth: {} } : undefined) },
      },
    });
    expect((await setModels("root", [flash, preferred, chat, plain], preferred)).status).toBe(202);
    other.setResponses([fauxAssistantMessage("hello")]);
    const pinned = await runId("hello from other");
    await answered(pinned, "hello");
    faux.setResponses([fauxAssistantMessage("hello")]);
    const { conversation: cycling } = await host.createConversation({
      cwd,
      prompt: "hello from flash",
      model: flash,
    });
    await answered(cycling, "hello");

    connected = false;
    const disconnected = await getModels();
    expect(disconnected.models.some(({ provider }) => provider === "other")).toBe(false);
    expect(disconnected.selections.root).toEqual({ scope: [flash, chat, plain] });
    expect(await conversationModelsOf(pinned)).toEqual({ role: "root", model: preferred });
    await expect(host.createConversation({ cwd, prompt: "no fallback" })).rejects.toThrow(
      "no model for root",
    );
    expect(await (await cycleModel(cycling, "forward")).json()).toMatchObject({ model: chat });
    expect(await (await cycleModel(cycling, "backward")).json()).toMatchObject({ model: flash });

    expect((await setModelScope("root", [chat, flash])).status).toBe(202);
    expect((await getModels()).selections.root).toEqual({ scope: [chat, flash] });
    connected = true;
    expect((await getModels()).selections.root).toEqual({
      scope: [chat, preferred, flash],
      default: preferred,
    });
  });

  test("a stale shortlist draft leaves a newly available preference alone", async () => {
    const other = fauxProvider({ provider: "other", models: [{ id: "model" }] });
    const preferred = { provider: "other", modelId: "model" };
    models.setProvider(other.provider);
    expect((await setModelScope("root", [flash, preferred, chat])).status).toBe(202);
    models.deleteProvider("other");
    const draft = (await getModels()).selections.root?.scope ?? [];
    expect(draft).toEqual([flash, chat]);
    models.setProvider(other.provider);

    expect((await editModelScope("root", scopeEdit(draft, []))).status).toBe(202);
    expect((await getModels()).selections.root).toEqual({ scope: [preferred], default: flash });
  });

  test("switching models clamps to the role's thinking target and restores it on the way back", async () => {
    await setModels("root", [flash, plain], flash);
    expect((await setThinking("root", "xhigh")).status).toBe(202);
    const id = await startRun("hello");
    await answered(id, "hello");
    expect((await agentOf(id))?.thinkingLevel).toBe("high");

    expect(await (await switchModel(id, plain)).json()).toEqual({
      model: plain,
      thinkingLevel: "off",
    });
    expect((await agentOf(id))?.thinkingLevel).toBe("off");

    expect(await (await switchModel(id, flash)).json()).toEqual({
      model: flash,
      thinkingLevel: "high",
    });
    expect((await agentOf(id))?.thinkingLevel).toBe("high");
  });

  test("a model switch during a run applies to the next prepared request", async () => {
    await setModels("root", [flash, chat], flash);
    let first: string | undefined;
    let second: string | undefined;
    let asked!: () => void;
    const reached = new Promise<void>((resolve) => (asked = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const held: FauxResponseStep = async (_request, _options, _state, model) => {
      first = model.id;
      asked();
      await gate;
      return fauxAssistantMessage("first");
    };
    const next: FauxResponseStep = (_request, _options, _state, model) => {
      second = model.id;
      return fauxAssistantMessage("second");
    };
    faux.setResponses([held, next]);

    const id = await runId("first");
    await reached;
    expect((await switchModel(id, chat)).status).toBe(200);
    release();
    await answered(id, "first");
    await host.continue(id, "second");
    await answered(id, "second");

    expect(first).toBe("deepseek-flash");
    expect(second).toBe("deepseek-chat");
  });

  test("conversation settings and the model shortlist survive a restart", async () => {
    const storage = new ReopenableStorage();
    const setup = hostSetup(faux, storage);
    faux.setResponses([fauxAssistantMessage("hello")]);
    const first = await openHost(setup);
    first.resume();
    await first.editModelScope("root", scopeEdit([flash], [flash, chat, plain]));
    await first.setModelDefault("root", flash);
    const { conversation: id } = await first.createConversation({ cwd, prompt: "hello" });
    await settled(first, id);
    await first.setConversationModel(id, chat);
    await first.setConversationThinking(id, chat, "low");
    await first.close();
    storage.reopen();

    const second = await openHost(setup, { defaults: false });
    expect(await agentOf(id, second)).toMatchObject({ model: chat, thinkingLevel: "low" });
    expect((await getModels(second.app)).selections.root).toEqual({
      scope: [flash, chat, plain],
      default: flash,
    });
    await second.close();
  });

  test("forks keep the model as of their entry, and an empty fork copies the current one", async () => {
    await setModels("root", [flash, chat], flash);
    const source = await startRun("say hello");
    const history = await answered(source, "hello");
    const at = history.find(({ kind }) => kind === "pi.assistant")?.id;
    if (at === undefined) throw new Error("the source answered nothing");

    expect((await switchModel(source, chat)).status).toBe(200);

    expect(await conversationModelsOf(await fork(source, Number(at)))).toEqual({
      role: "root",
      model: flash,
    });
    expect(await conversationModelsOf(await fork(source))).toEqual({
      role: "root",
      model: chat,
    });
  });

  test("changes to the saved default affect only future conversations", async () => {
    await setModels("root", [flash], flash);
    faux.setResponses([fauxAssistantMessage("first")]);
    const existing = await runId("first");
    await answered(existing, "first");
    await setModels("root", [chat, plain], chat);

    expect(await conversationModelsOf(existing)).toEqual({ role: "root", model: flash });

    faux.setResponses([fauxAssistantMessage("second")]);
    const future = await runId("second");
    await answered(future, "second");
    expect(await conversationModelsOf(future)).toEqual({ role: "root", model: chat });
  });

  test("a run may start on an explicit model outside the root shortlist without saving a default", async () => {
    await setModels("root", [flash], flash);
    faux.setResponses([fauxAssistantMessage("pending")]);
    const response = await app.request("/api/conversations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "pending", cwd, model: chat }),
    });
    expect(response.status).toBe(201);
    const created = (await response.json()) as { conversation: number };
    const id = created.conversation;
    expect(response.headers.get("location")).toBe(`/api/conversations/${id}`);
    expect(created).toEqual({ conversation: id, model: chat, thinkingLevel: "high" });
    await answered(id, "pending");

    expect(await conversationModelsOf(id)).toEqual({ role: "root", model: chat });
    expect((await getModels()).selections.root).toEqual({ scope: [flash], default: flash });
  });

  test("an explicit thinking level applies from the first request and only to that conversation", async () => {
    await setThinking("root", "medium");
    const reportLevel =
      (turn: string): FauxResponseStep =>
      (_request, options) =>
        fauxAssistantMessage(`${turn}: ${options?.reasoning ?? "off"}`);
    faux.setResponses([reportLevel("first"), reportLevel("second"), reportLevel("fresh")]);

    const response = await run("first message", { model: chat, thinkingLevel: "low" });
    expect(response.status).toBe(201);
    const { conversation: id } = (await response.json()) as { conversation: number };
    await answered(id, "first: low");
    await host.continue(id, "still low?");
    await answered(id, "second: low");

    const next = await run("use defaults");
    const { conversation: fresh } = (await next.json()) as { conversation: number };
    expect(next.status).toBe(201);
    await answered(fresh, "fresh: medium");
    expect(await agentOf(fresh)).toMatchObject({ model: flash, thinkingLevel: "medium" });
    expect(await host.thinkingDefaults()).toEqual({
      root: "medium",
      worker: "high",
      researcher: "high",
    });
  });

  test("invalid or unsupported startup thinking fails before creating a conversation", async () => {
    const invalid = await run("refused", { model: flash, thinkingLevel: "loud" });
    expect(invalid.status).toBe(500);
    expect(await invalid.text()).toContain("/thinkingLevel");

    const unbound = await run("refused", { thinkingLevel: "low" });
    expect(unbound.status).toBe(500);
    expect(await unbound.text()).toContain("thinkingLevel requires a model");

    const unsupported = await run("refused", { model: plain, thinkingLevel: "low" });
    expect(unsupported.status).toBe(500);
    expect(await unsupported.text()).toContain(
      "deepseek/deepseek-plain does not support thinking level low",
    );
    expect(host.summaries).toEqual([]);
    expect(faux.state.callCount).toBe(0);
  });

  test("a refused explicit model creates no conversation and leaves model selections unchanged", async () => {
    await setModels("root", [flash], flash);
    const saved = (await getModels()).selections;
    const choose = (model: ModelRef) =>
      app.request("/api/conversations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "refused", cwd, model }),
      });

    const nope: ModelRef = { provider: "nope", modelId: "model" };
    const unknown = await choose(nope);
    expect(unknown.status).toBe(500);
    expect(await unknown.text()).toContain("unknown model: nope/model");

    // A known model whose provider has no auth is refused by name, never replaced by a fallback.
    const groq: ModelRef = { provider: "groq", modelId: "openai/gpt-oss-20b" };
    const unavailable = await choose(groq);
    expect(unavailable.status).toBe(500);
    expect(await unavailable.text()).toContain("model groq/openai/gpt-oss-20b is not available");

    expect(host.summaries).toEqual([]);
    expect((await getModels()).selections).toEqual(saved);
  });

  test("an empty prompt is rejected", async () => {
    const run = await app.request("/api/conversations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "  \n\t", cwd: "/key/repo" }),
    });
    expect(run.status).toBe(500);
    expect(await run.text()).toContain("/prompt");

    const message = await app.request("/api/conversations/1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "  \n\t" }),
    });
    expect(message.status).toBe(500);
    expect(await message.text()).toContain("/prompt");
  });

  test("a run without a cwd is rejected", async () => {
    const response = await app.request("/api/conversations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "say hello", cwd: "" }),
    });
    expect(response.status).toBe(500);
    expect(await response.text()).toContain("/cwd");
  });

  test("a run that omits its cwd is rejected at that field", async () => {
    const response = await app.request("/api/conversations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "hi" }),
    });
    expect(response.status).toBe(500);
    expect(await response.text()).toContain("/cwd");
  });

  test("an interrupt is accepted and an unknown transcript is refused", async () => {
    const id = await startRun("say hello");
    const abort = await app.request(`/api/conversations/${id}/abort`, { method: "POST" });
    expect(abort.status).toBe(202);

    const unknown = await app.request("/api/conversations/999999/abort", { method: "POST" });
    expect(unknown.status).toBe(500);
    expect(await unknown.text()).toBe("Error: no conversation #999999");
  });

  test("an interrupted conversation stops streaming: the green dot says it", async () => {
    const hung = unanswered();
    faux.setResponses([hung.step]);

    const list = await openList();
    await run("say hello");
    const [running] = await list.until((frame: readonly Summary[]) => frame.length > 0);
    await hung.reached;
    expect(running.streaming).toBe(true);

    await app.request(`/api/conversations/${running.id}/abort`, { method: "POST" });
    await list.until((frame: readonly Summary[]) =>
      frame.some((item) => item.id === running.id && !item.streaming && !item.attention),
    );
    await list.close();
  });

  test("a restarted host lists the same conversations with their opening titles", async () => {
    // One storage across two hosts: the opening transcript entry names the root after restart.
    // Closing a Session closes its storage, so the second opening reopens the same in-memory one.
    const storage = new ReopenableStorage();
    const setup = hostSetup(faux, storage);

    faux.setResponses([fauxAssistantMessage("hello")]);
    const first = await openHost(setup);
    first.resume();
    const { conversation: id } = await first.createConversation({ cwd, prompt: "say hello" });
    await settled(first, id);
    await first.close();
    storage.reopen();

    const second = await openHost(setup);
    second.resume();
    expect(second.summaries).toEqual([
      {
        id,
        title: "say hello",
        role: "root",
        cwd: cwd,
        depth: 0,
        streaming: false,
        attention: true,
      },
    ]);
    // The stop survived the restart unseen: looking at it retires the mark again.
    const watch = await second.watch(id);
    if (watch === undefined) throw new Error(`no conversation #${id}`);
    await watch.stop();
    expect(second.summaries[0]?.attention).toBe(false);
    await second.close();
  });

  test("delegation descriptions stay fixed through follow-ups and a host restart", async () => {
    await host.close();
    const storage = new ReopenableStorage();
    const setup = hostSetup(faux, storage);
    host = await openHost(setup);
    host.resume();
    app = host.app;

    const delegated = fauxAssistantMessage(
      [
        fauxToolCall("delegate", {
          role: "worker",
          description: "Fix streaming cancellation",
          name: "stream-fix",
          prompt: "implement the streaming fix",
        }),
        fauxToolCall("delegate", {
          role: "researcher",
          description: "Explain crash recovery",
          name: "crash-recovery",
          prompt: "investigate recovery details",
        }),
      ],
      { stopReason: "toolUse" },
    );
    const answer = route(turn("reviewed both"), {
      "implement the streaming fix": turn("implemented"),
      "investigate recovery details": turn("findings"),
    });
    faux.setResponses([delegated, answer, answer, answer]);
    const root = await runId("split the work\nHere are the full instructions.");
    await settled(host, root);
    const before = host.summaries.map(({ id, title, role }) => ({ id, title, role }));
    expect(before).toHaveLength(3);
    expect(before[0]).toEqual({ id: root, title: "split the work", role: "root" });
    expect(before).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ title: "Fix streaming cancellation", role: "worker" }),
        expect.objectContaining({ title: "Explain crash recovery", role: "researcher" }),
      ]),
    );

    faux.setResponses([turn("follow-up done"), turn("follow-up done")]);
    for (const child of before.filter(({ role }) => role !== "root")) {
      await host.continue(child.id, "A different follow-up assignment");
      await answered(child.id, "follow-up done");
    }
    expect(host.summaries.map(({ id, title, role }) => ({ id, title, role }))).toEqual(before);

    await host.close();
    storage.reopen();
    host = await openHost(setup);
    expect(host.summaries.map(({ id, title, role }) => ({ id, title, role }))).toEqual(before);
  });

  test("a restarted host's first list carries the recovered run", async () => {
    // A run still in flight when the host died recovers as live: the list the reopened host
    // publishes at open says streaming and does not flag.
    const storage = new ReopenableStorage();
    const setup = hostSetup(faux, storage);

    const hung = unanswered();
    faux.setResponses([hung.step]);
    const first = await openHost(setup);
    first.resume();
    const { conversation: id } = await first.createConversation({ cwd, prompt: "say hello" });
    await hung.reached;
    await first.close();
    storage.reopen();

    // The reopened host is not resumed: the list it publishes at open is the one under test.
    const second = await openHost(setup);
    expect(second.summaries).toEqual([
      {
        id,
        title: "say hello",
        role: "root",
        cwd: cwd,
        depth: 0,
        streaming: true,
        attention: false,
      },
    ]);
    await second.close();
  });

  test("a transcript list streams a snapshot and later changes", async () => {
    const response = await app.request("/api/conversations");
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const frames = new Frames(response.body as ReadableStream<Uint8Array>);
    // Before any publish the stream sends the empty list it opened on.
    await frames.until((frame: readonly Summary[]) => frame.length === 0);

    faux.setResponses([fauxAssistantMessage("hello")]);
    await run("say hello");

    const listed = await frames.until((frame: readonly Summary[]) => frame.length > 0);
    expect(listed.map(({ title }) => title)).toEqual(["say hello"]);
    await frames.close();
  });

  test("a run answers the conversation it starts, whatever the prompt's shape", async () => {
    const id = await startRun("say hello\nand more");
    const list = await openList();
    const listed = await list.until((frame: readonly Summary[]) => frame.length > 0);
    await list.close();
    // The run's one conversation is listed, named by the prompt's first line.
    expect(listed[0]).toMatchObject({ id, title: "say hello" });
  });

  test("a fork inherits the history to its entry and lists as its own root", async () => {
    const list = await openList();
    faux.setResponses([fauxAssistantMessage("hello"), fauxAssistantMessage("hello again")]);
    const source = await runId("say hello");
    await answered(source, "hello");
    await host.continue(source, "again");
    const history = await answered(source, "hello again");
    const at = history.find(({ kind }) => kind === "pi.assistant")?.id;
    if (at === undefined) throw new Error("the source answered nothing");
    const calls = faux.state.callCount;

    const forked = await app.request(`/api/conversations/${source}/fork`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ at: Number(at) }),
    });
    expect(forked.status).toBe(202);
    const { conversation: fork } = (await forked.json()) as { conversation: number };
    expect(fork).toBeGreaterThan(source);
    // Forking submits nothing: no model request, and the source keeps every entry it had.
    expect(faux.state.callCount).toBe(calls);
    expect((await host.entries(source, { order: "ascending" }, 100)).items).toEqual(history);

    // The fork is an independent root, listed without a prompt of its own: it is named by the
    // one it inherited, at the top level rather than beneath its source.
    const listed = await list.until((frame: readonly Summary[]) =>
      frame.some(({ id }) => id === fork),
    );
    await list.close();
    expect(listed.find(({ id }) => id === fork)).toMatchObject({
      title: "say hello",
      role: "root",
      cwd: cwd,
      depth: 0,
      streaming: false,
    });
    expect(listed.filter(({ depth }) => depth === 0).map(({ id }) => id)).toEqual([fork, source]);

    const watch = await host.watch(fork);
    if (watch === undefined) throw new Error(`no conversation #${fork}`);
    expect(watch.value.conversation.parent).toEqual({ conversationId: source, at });
    // The history is inherited up to and including the chosen entry, and nothing past it.
    expect(watch.value.entries.map(({ id }) => Number(id))).toEqual(
      history.filter(({ id }) => Number(id) <= Number(at)).map(({ id }) => Number(id)),
    );
    await watch.stop();

    // The fork answers for itself, from the history it inherited: its own run, its own entries,
    // and the source still exactly as it was.
    let asked = "";
    faux.setResponses([
      (request) => {
        asked = requestText(request.messages);
        return fauxAssistantMessage("the fork answers");
      },
    ]);
    const message = await app.request(`/api/conversations/${fork}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "go on" }),
    });
    expect(message.status).toBe(202);
    const grown = await answered(fork, "the fork answers");
    // Its request carries the history it inherited, up to the entry it forked at and no further.
    expect(asked).toContain("say hello");
    expect(asked).not.toContain("again");
    const own = grown.filter((entry) => entry.conversationId === fork);
    expect(own.map(({ kind }) => kind)).toEqual(["pi.user", "pi.system", "pi.assistant"]);
    expect(own[1].model?.[0]).toMatchObject({
      role: "system",
      sections: { recall: expect.stringContaining(`is ${fork}.`) },
    });
    expect(grown.at(-1)?.model?.[0]).toMatchObject({
      role: "assistant",
      content: [{ text: "the fork answers" }],
    });
    expect((await host.entries(source, { order: "ascending" }, 100)).items).toEqual(history);
    expect(faux.state.callCount).toBe(calls + 1);
  });

  test("an empty fork starts from nothing with its source's agent", async () => {
    faux.setResponses([fauxAssistantMessage("hello")]);
    const source = await runId("say hello");
    const history = await answered(source, "hello");

    const forked = await app.request(`/api/conversations/${source}/fork`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(forked.status).toBe(202);
    const { conversation: fork } = (await forked.json()) as { conversation: number };
    expect(fork).toBeGreaterThan(source);

    const watch = await host.watch(fork);
    if (watch === undefined) throw new Error(`no conversation #${fork}`);
    // Nothing inherited and no parent entry to inherit from, but the agent as it stands now.
    expect(watch.value.conversation.parent).toBeUndefined();
    expect(watch.value.entries).toEqual([]);
    expect(watch.value.docs["pi.agent"]).toMatchObject({
      model: { provider: "deepseek", modelId: "deepseek-flash" },
      cwd: cwd,
      thinkingLevel: "high",
      instructions: AGENT_INSTRUCTIONS,
    });
    await watch.stop();

    // The fork's first request carries the prompt and the system it builds, none of the source's run.
    let asked = "";
    faux.setResponses([
      (request) => {
        asked = requestText(request.messages);
        return fauxAssistantMessage("a fresh start");
      },
    ]);
    const message = await app.request(`/api/conversations/${fork}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "start over" }),
    });
    expect(message.status).toBe(202);
    const grown = await answered(fork, "a fresh start");
    expect(asked).not.toContain("hello");
    expect(grown.map(({ kind }) => kind)).toEqual(["pi.user", "pi.system", "pi.assistant"]);
    expect((await host.entries(source, { order: "ascending" }, 100)).items).toEqual(history);
  });

  test("a fork of an unknown transcript is refused, and the entry id is validated", async () => {
    const unknown = await app.request("/api/conversations/999999/fork", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ at: 3 }),
    });
    expect(unknown.status).toBe(500);
    expect(await unknown.text()).toBe("Error: no conversation #999999");

    const id = await startRun("say hello");
    const invalid = await app.request(`/api/conversations/${id}/fork`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ at: "first" }),
    });
    expect(invalid.status).toBe(500);
    expect(await invalid.text()).toContain("/at");
  });

  test("a delegating root lists its worker's purpose beneath it", async () => {
    const delegated = fauxAssistantMessage(
      fauxToolCall("delegate", {
        role: "worker",
        description: "Fix cancellation during streaming",
        name: "a",
        prompt: "task for a",
      }),
      { stopReason: "toolUse" },
    );
    const answer = route(turn("summed"), { "task for a": turn("a answers") });
    faux.setResponses([delegated, answer, answer]);
    const list = await openList();
    await runId("kick off");
    const listed = await list.until((frame: readonly Summary[]) => allTitled(frame, 2));
    await list.close();

    // The title describes the work; the role comes from the tool that owns it.
    expect(listed.map(({ title, depth, role }) => ({ title, depth, role }))).toEqual([
      { title: "kick off", depth: 0, role: "root" },
      { title: "Fix cancellation during streaming", depth: 1, role: "worker" },
    ]);
    // The child's conversation lists beneath its root.
    expect(listed[1].id).toBeGreaterThan(listed[0].id);
    // The child's worktree is keyed by the delegate call's task id under the key data directory.
    expect(listed[1].cwd).toContain(`${join(dataDir(), "worktrees")}/`);
  });

  test("a researcher lists its purpose rather than its instructions and keeps its root's place", async () => {
    const delegated = fauxAssistantMessage(
      [
        fauxToolCall("delegate", {
          role: "researcher",
          description: "Check list description rendering",
          name: "list-rendering",
          prompt: "does SelectList paint descriptions?\nand how wide",
        }),
        fauxText("I started a researcher."),
      ],
      { stopReason: "toolUse" },
    );
    const answer = route(turn("nothing left to do"), {
      "does SelectList paint descriptions?": fauxAssistantMessage("yes, in its right column"),
    });
    faux.setResponses([delegated, answer, answer]);
    const list = await openList();
    await runId("research the list");
    const listed = await list.until(
      (frame: readonly Summary[]) =>
        allTitled(frame, 2) && frame.some(({ role, attention }) => role === "root" && attention),
    );
    await list.close();

    // The root carries the question; the researcher wears its own role and title.
    expect(listed.map(({ title, attention, role }) => ({ title, attention, role }))).toEqual([
      { title: "research the list", attention: true, role: "root" },
      { title: "Check list description rendering", attention: false, role: "researcher" },
    ]);
    // A researcher reads where its root runs, with the researcher's read-only instructions.
    expect(listed[1].cwd).toBe(cwd);
    expect((await agentOf(listed[1].id))?.instructions).toBe(RESEARCHER_INSTRUCTIONS);
  });

  test("a root stays live while its child runs, then asks for attention", async () => {
    const child = held("a answers");
    const answer = route(turn("summed"), { "task for a": child.step });
    faux.setResponses([turn("I delegated a.", ["a"]), answer, answer]);
    const list = await openList();
    await runId("kick off");
    await child.asked;
    const running = await list.until(
      (frame: readonly Summary[]) =>
        frame.some(({ role, streaming }) => role === "root" && streaming) &&
        frame.some(({ role, streaming }) => role === "worker" && streaming),
    );
    child.release();
    const listed = await list.until(
      (frame: readonly Summary[]) =>
        allTitled(frame, 2) && frame.some(({ role, attention }) => role === "root" && attention),
    );
    await list.close();

    // The root waits on its child; both rows say their own run is in flight.
    expect(running.map(({ role, streaming }) => ({ role, streaming }))).toEqual([
      { role: "root", streaming: true },
      { role: "worker", streaming: true },
    ]);
    // The child's result returns to the root, so only the root asks for attention.
    expect(listed.map(({ title, attention }) => ({ title, attention }))).toEqual([
      { title: "kick off", attention: true },
      { title: "a", attention: false },
    ]);
  });

  test("only the root gets attention when it ends", async () => {
    const answer = route(turn("summed"), { "task for a": turn("a answers") });
    faux.setResponses([turn("I delegated a.", ["a"]), answer, answer]);
    const list = await openList();
    await runId("kick off");
    const listed = await list.until(
      (frame: readonly Summary[]) =>
        allTitled(frame, 2) && frame.some(({ role, attention }) => role === "root" && attention),
    );
    await list.close();

    expect(listed.map(({ title, attention }) => ({ title, attention }))).toEqual([
      { title: "kick off", attention: true },
      { title: "a", attention: false },
    ]);
  });

  test("a run that ends without an answer needs attention", async () => {
    faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "the model broke" }),
    ]);
    const list = await openList();
    await run("say hello");
    const listed = await list.until((frame: readonly Summary[]) =>
      frame.some((item) => item.attention),
    );
    await list.close();

    // The dot stops and the bang asks; the list never spells the reason out — the transcript
    // carries the model's own error text.
    expect(listed.find((item) => item.title === "say hello")).toMatchObject({
      streaming: false,
      attention: true,
    });
  });

  test("opening a transcript retires its need for attention", async () => {
    const list = await openList();
    const id = await startRun("say hello");
    await list.until((frame: readonly Summary[]) =>
      frame.some((item) => item.id === id && item.attention),
    );

    // Attaching the transcript's view is the human looking: the mark retires, in every list.
    const transcript = await openTranscript(id);
    await transcript.until(({ view }) => view.conversation.id === id);
    await transcript.close();
    await list.until((frame: readonly Summary[]) =>
      frame.some((item) => item.id === id && !item.attention),
    );
    await list.close();
  });

  test("a stop that lands under a transcript watch is already seen", async () => {
    const answer = held("hello");
    faux.setResponses([answer.step]);
    const list = await openList();
    const id = await runId("say hello");
    await answer.asked;

    // The human is looking when the run ends, so no flag ever lands.
    const transcript = await openTranscript(id);
    await transcript.until(({ view }) => view.conversation.id === id);
    answer.release();
    const stopped = await list.until((frame: readonly Summary[]) =>
      frame.some((item) => item.id === id && !item.streaming),
    );
    await transcript.close();
    await list.close();

    expect(stopped.find((item) => item.id === id)).toMatchObject({
      streaming: false,
      attention: false,
    });
  });

  test("a continued conversation flags again when its new run ends", async () => {
    const list = await openList();
    const id = await startRun("say hello");
    await list.until((frame: readonly Summary[]) =>
      frame.some((item) => item.id === id && item.attention),
    );
    const transcript = await openTranscript(id);
    await transcript.until(({ view }) => view.conversation.id === id);
    await transcript.close();
    await list.until((frame: readonly Summary[]) =>
      frame.some((item) => item.id === id && !item.attention),
    );

    // The run the looker starts ends as a new stop, unseen: it flags again.
    faux.setResponses([fauxAssistantMessage("hello again")]);
    const message = await app.request(`/api/conversations/${id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "again" }),
    });
    expect(message.status).toBe(202);
    await list.until((frame: readonly Summary[]) =>
      frame.some((item) => item.id === id && item.attention && !item.streaming),
    );
    await list.close();
  });

  test("interleaved roots keep one block each by their root, not their newest child", async () => {
    const child = held("a answers");
    const first: FauxResponseStep = (request) =>
      request.messages.at(-1)?.role === "toolResult"
        ? turn("the first summed")
        : turn("the first delegates a.", ["a"]);
    const second: FauxResponseStep = (request) =>
      request.messages.at(-1)?.role === "toolResult"
        ? turn("the second summed")
        : turn("the second delegates b.", ["b"]);
    const step = route(turn("unexpected"), {
      "the first": first,
      "the second": second,
      "task for a": child.step,
      "task for b": turn("b answers"),
    });
    faux.setResponses(Array.from({ length: 8 }, () => step));
    const list = await openList();
    await runId("the first");
    await child.asked;
    await runId("the second");

    // The second root is newer, so its block leads while the first's child is held.
    const midway = await list.until(
      (frame: readonly Summary[]) =>
        allTitled(frame, 4) &&
        frame.some(
          ({ title, role, streaming }) => title === "the first" && role === "root" && streaming,
        ) &&
        frame.some(
          ({ title, role, streaming }) => title === "b" && role === "worker" && !streaming,
        ),
    );
    expect(midway.map(({ title, depth }) => ({ title, depth }))).toEqual([
      { title: "the second", depth: 0 },
      { title: "b", depth: 1 },
      { title: "the first", depth: 0 },
      { title: "a", depth: 1 },
    ]);
    const firstRoot = midway.find(({ title }) => title === "the first");
    if (firstRoot === undefined) throw new Error("the first root left the list");

    child.release();
    const listed = await list.until(
      (frame: readonly Summary[]) =>
        frame.length === 4 && frame.some(({ id, attention }) => id === firstRoot.id && attention),
    );
    await list.close();

    // The first's child arrives after every conversation above, and still its block stays below:
    // a block answers to its root, not to the newest conversation in it.
    expect(listed.map(({ title, depth }) => ({ title, depth }))).toEqual([
      { title: "the second", depth: 0 },
      { title: "b", depth: 1 },
      { title: "the first", depth: 0 },
      { title: "a", depth: 1 },
    ]);
    expect(listed[2].id).toBeLessThan(listed[0].id);
  });

  test("a transcript streams its view and the stats the view cannot carry", async () => {
    const reply = held("hello");
    faux.setResponses([reply.step]);
    const id = await runId("say hello");
    await reply.asked;
    const transcript = await openTranscript(id);

    const opening = present(await transcript.next());
    expect(opening.frame.event).toBe("snapshot");
    expect(opening.snapshot.stats.contextWindow).toBeGreaterThan(0);
    expect(opening.snapshot.contextTokens).toBeGreaterThan(0);
    reply.release();

    const { view, stats } = await transcript.until(({ view }) =>
      view.entries.some((entry) => entry.kind === "pi.assistant"),
    );
    expect(view.conversation.id).toBe(id);
    expect(view.entries.map((entry) => entry.kind)).toEqual([
      "pi.user",
      "pi.system",
      "pi.assistant",
    ]);
    const answer = view.entries.at(-1)?.model?.[0];
    expect(answer).toMatchObject({ role: "assistant", content: [{ text: "hello" }] });
    expect(view.docs["pi.agent"]).toMatchObject({
      model: { modelId: "deepseek-flash" },
      thinkingLevel: "high",
    });
    expect(stats).toEqual(opening.snapshot.stats);
    await transcript.close();
  });

  test("a steer streams in the inbox before it enters the transcript", async () => {
    const reply = held("first answer");
    faux.setResponses([reply.step, turn("second answer")]);
    const id = await runId("start working");
    await reply.asked;
    const transcript = await openTranscript(id);
    try {
      const prompt = "Use pnpm, not npm";
      const hasSteer = (view: TranscriptSnapshot["view"]) =>
        view.entries.some((entry) =>
          entry.model?.some((message) => message.role === "user" && message.content === prompt),
        );
      const response = await app.request(`/api/conversations/${id}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt }),
      });
      expect(response.status).toBe(202);
      const queued = await transcript.until(({ view }) => !!view.docs["pi.inbox"]?.items.length);
      expect(queued.view.docs["pi.inbox"]?.items).toMatchObject([
        { mode: "steer", content: prompt },
      ]);
      expect(hasSteer(queued.view)).toBe(false);

      reply.release();
      const placed = await transcript.until(({ view }) => hasSteer(view));
      expect(placed.view.docs["pi.inbox"]?.items).toEqual([]);
    } finally {
      reply.release();
      await transcript.close();
    }
  });

  test("dequeue returns queued messages in order without interrupting the run", async () => {
    const reply = held("original answer");
    faux.setResponses([reply.step]);
    const id = await runId("start working");
    await reply.asked;
    const transcript = await openTranscript(id);
    try {
      const messages = ["Use pnpm, not npm", "Run the tests"];
      for (const prompt of messages) {
        const submitted = await app.request(`/api/conversations/${id}/messages`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ prompt }),
        });
        expect(submitted.status).toBe(202);
      }
      await transcript.until(({ view }) => view.docs["pi.inbox"]?.items.length === 2);

      const restored = await app.request(`/api/conversations/${id}/dequeue`, { method: "POST" });
      expect(restored.status).toBe(200);
      expect(await restored.json()).toEqual({ messages });
      await transcript.until(({ view }) => view.docs["pi.inbox"]?.items.length === 0);

      reply.release();
      const { view } = await transcript.until(({ view }) =>
        view.entries.some((entry) => entry.kind === "pi.assistant"),
      );
      expect(view.entries.at(-1)?.model?.[0]).toMatchObject({
        role: "assistant",
        content: [{ text: "original answer" }],
      });
      expect(view.entries.filter((entry) => entry.kind === "pi.user")).toHaveLength(1);
    } finally {
      reply.release();
      await transcript.close();
    }
  });

  test("captures transcript-v1 fixtures from the host", async () => {
    const { host: fixture, create, frames, observe, commit } = await transcriptHost(faux);
    try {
      const id = await create();
      // Make the footer refresh observable without depending on the checkout running the test.
      const stats = fixture.stats.bind(fixture);
      const statsFor = async (view: ConversationView) => {
        const value = await stats(view);
        return (view.docs["pi.agent"] as AgentState).model?.modelId === flash.modelId
          ? { ...value, branch: "fixture" }
          : value;
      };
      vi.spyOn(fixture, "stats").mockImplementation(statsFor);
      const history = await observe(id);
      const capture = new CaptureStream(await frames(id));
      const expected = async () => {
        const view = history.current();
        return {
          view,
          stats: await statsFor(view),
          contextTokens: await fixture.contextTokens(id),
        };
      };
      const first = await capture.read("snapshot", await expected());
      const contract = compile(TranscriptSnapshot);
      const wire = JSON.parse(first.data) as TranscriptSnapshot;
      expect(contract.check({ ...wire, stats: undefined })).toBe(false);
      expect(contract.check({ ...wire, stats: { ...wire.stats, branch: null } })).toBe(false);
      expect(contract.check({ ...wire, view: { ...wire.view, before: null } })).toBe(false);
      expect(
        contract.check({ ...wire, view: { ...wire.view, conversation: { id: String(id) } } }),
      ).toBe(false);

      const tool = fauxToolCall("fixture_tool", { path: "test.txt" }, { id: "fixture-call" });
      await commit(async (tx) => {
        await tx.appendEntry(id, {
          kind: "pi.user",
          model: [{ role: "user", content: "Check the file", timestamp: 1 }],
        });
        await tx.appendEntry(id, {
          kind: "pi.assistant",
          model: [fauxAssistantMessage([tool], { stopReason: "toolUse", timestamp: 2 })],
        });
        (await tx.doc(LiveDoc, id)).tools = [
          { callId: tool.id, name: tool.name, status: "running" },
        ];
      });
      await capture.read("delta", await expected());
      await commit(async (tx) => {
        const slot = present((await tx.doc(LiveDoc, id)).tools)[0];
        slot.output = "reading…";
        slot.details = { "a/~": null, removed: true };
      });
      await capture.read("delta", await expected());
      await commit(async (tx) => {
        const slot = present((await tx.doc(LiveDoc, id)).tools)[0];
        slot.output = undefined; // Durable materializes an absent field, not an undefined JSON value.
        const details = present(slot.details) as JsonObject;
        details["a/~"] = [null, "ok"];
        delete details.removed;
        details.added = null;
      });
      await capture.read("delta", await expected());
      await commit(async (tx) => {
        await tx.appendEntry(id, {
          kind: "pi.tool-result",
          model: [
            {
              role: "toolResult",
              toolCallId: tool.id,
              toolName: tool.name,
              content: [fauxText("read test.txt")],
              details: { "a/~": null },
              isError: false,
              timestamp: 2,
            },
          ],
        });
        delete (await tx.doc(LiveDoc, id)).tools;
      });
      await capture.read("delta", await expected());
      await commit(async (tx) => {
        (await tx.doc(LiveDoc, id)).generation = { attempt: 1, message: draft("It's") };
      });
      await capture.read("delta", await expected());
      await commit(async (tx) => {
        const live = await tx.doc(LiveDoc, id);
        const content = present(live.generation?.message).content;
        const block = content[0];
        if (block.type !== "text") throw new Error("expected a draft text block");
        appendText(block, "text", " clean.");
        content.push(fauxText("No edits needed."));
      });
      await capture.read("delta", await expected());
      await commit(async (tx) => {
        await tx.appendEntry(id, {
          kind: "pi.assistant",
          model: [draft("It's clean. No edits needed.", "stop")],
        });
        delete (await tx.doc(LiveDoc, id)).generation;
      });
      const settlement = await capture.read("delta", await expected());
      expect(settlement.expected).toMatchObject({ view: { docs: { "pi.live": {} } } });
      await commit((tx) => tx.retireDoc(LiveDoc, id));
      await capture.read("delta", await expected());
      const switched = await fixture.setConversationModel(id, chat);
      expect(switched.model).toEqual(chat);
      const metadata = await capture.read("delta", await expected());
      expect(metadata.expected).not.toHaveProperty("stats.branch");
      await capture.close();
      history.detach();

      const window = await create();
      const append = (from: number, to: number) =>
        commit(async (tx) => {
          for (let n = from; n < to; n++)
            await tx.appendEntry(window, {
              kind: "pi.user",
              model: [
                {
                  role: "user",
                  content: `line ${n}`,
                  timestamp: n,
                },
              ],
            });
        });
      await append(0, 50);
      const windowSource = await observe(window);
      const trim = new CaptureStream(await frames(window));
      const windowExpected = async (view = windowSource.current()) => ({
        view,
        stats: await fixture.stats(view),
        contextTokens: await fixture.contextTokens(window),
      });
      await trim.read("snapshot", await windowExpected());
      await append(50, 100);
      expect(windowSource.current().entries).toHaveLength(100);
      expect(windowSource.current().before).toBeUndefined();
      await trim.read("delta", await windowExpected());
      await append(100, 101);
      expect(windowSource.current().entries).toHaveLength(50);
      expect(windowSource.current().before).toBeDefined();
      await trim.read("delta", await windowExpected());
      await trim.close();
      windowSource.detach();

      await append(101, 153);
      const reconnectSource = await observe(window);
      const reconnect = new CaptureStream(await frames(window));
      await reconnect.read("snapshot", await windowExpected(reconnectSource.current()));
      expect(reconnectSource.current().before).toBeGreaterThan(
        Number(windowSource.current().entries.at(-1)?.id),
      );
      await reconnect.close();
      reconnectSource.detach();
      await fixtures({
        "tool-live-settlement": capture.events,
        "window-trim": trim.events,
        reconnect: reconnect.events,
      });
    } finally {
      await fixture.close();
    }
  });

  test("a slow transcript reader gets a fresh snapshot after Durable overflows", async () => {
    const { host: fixture, create, frames, observe, commit } = await transcriptHost(faux);
    try {
      const id = await create();
      const history = await observe(id);
      const stats = fixture.stats.bind(fixture);
      const contextTokens = fixture.contextTokens.bind(fixture);
      const refresh = vi.spyOn(fixture, "stats");
      const tokens = vi.spyOn(fixture, "contextTokens");
      const expected = async () => {
        const view = history.current();
        return { view, stats: await stats(view), contextTokens: await contextTokens(id) };
      };
      const opening = await expected();
      // Leave the opening snapshot queued in the response. The next write will wait for a reader.
      const stream = new CaptureStream(await frames(id));
      const setDetails = (details: { [key: string]: number }) =>
        commit(async (tx) => {
          const live = await tx.doc(LiveDoc, id);
          if (live.tools === undefined)
            live.tools = [{ callId: "c1", name: "tool", status: "running" }];
          live.tools[0].details = details;
        });
      await vi.waitFor(() => expect(tokens).toHaveBeenCalledTimes(1));
      await setDetails({});
      await vi.waitFor(() => expect(tokens).toHaveBeenCalledTimes(2));
      const blocked = await expected();
      // Each commit stays below the document tracker's own replacement threshold.
      for (let batch = 0; batch < 3; batch++) {
        await commit(async (tx) => {
          const details = present((await tx.doc(LiveDoc, id)).tools)[0].details as Record<
            string,
            number
          >;
          for (let i = batch * 3500; i < (batch + 1) * 3500; i++) details[`key${i}`] = i;
        });
      }
      await setDetails({ newest: 1 });
      const newest = await expected();
      expect(refresh).toHaveBeenCalledTimes(1);
      await stream.read("snapshot", opening);
      await stream.read("delta", blocked);
      await stream.read("snapshot", newest);
      await setDetails({ newest: 2 });
      await stream.read("delta", await expected());
      expect(refresh).toHaveBeenCalledTimes(2);
      history.detach();
      await fixture.close();
      expect(await stream.next()).toBeUndefined();
    } finally {
      // Host.close also handles an already closed Harness.
      await fixture.close();
    }
  });

  test("closing the body or failing the opening send releases the transcript watch", async () => {
    const { host: fixture, create, frames } = await transcriptHost(faux);
    try {
      const id = await create();
      const watch = vi.spyOn(fixture, "watch");
      const gate = Promise.withResolvers<Stats>();
      const stats = vi.spyOn(fixture, "stats").mockReturnValueOnce(gate.promise);
      const cancel = await frames(id);
      expect(stats).toHaveBeenCalledTimes(1);
      await cancel.close();
      const cancelled = await watch.mock.results[0].value;
      expect(await cancelled?.closed).toEqual({ kind: "stopped" });
      gate.resolve({ contextWindow: 1024 });

      const failure = new Error("cannot calculate stats");
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      stats.mockRejectedValueOnce(failure);
      const failed = await frames(id);
      expect(await failed.next()).toBeUndefined();
      expect(errors).toHaveBeenCalledWith(failure);
      const released = await watch.mock.results[1].value;
      expect(await released?.closed).toEqual({ kind: "stopped" });
    } finally {
      await fixture.close();
    }
  });

  test("draft deltas scale with the suffix, not the draft prefix or settled result", async () => {
    const { host: fixture, create, frames, observe, commit } = await transcriptHost(faux);
    // The settled result's size affects the context estimate, independently of the view ops.
    vi.spyOn(fixture, "contextTokens").mockResolvedValue(1024);
    const bytes = ({ event, data }: { event: string; data: string }) =>
      Buffer.byteLength(`event: ${event}\ndata: ${data}\n\n`);
    try {
      const sample = async (resultSize: number, draftSize: number) => {
        const id = await create();
        await commit(async (tx) => {
          await tx.appendEntry(id, {
            kind: "pi.tool-result",
            model: [
              {
                role: "toolResult",
                toolCallId: "c1",
                toolName: "big",
                content: [fauxText("x".repeat(resultSize))],
                isError: false,
                timestamp: 1,
              },
            ],
          });
          (await tx.doc(LiveDoc, id)).generation = {
            attempt: 1,
            message: draft("d".repeat(draftSize)),
          };
        });
        const history = await observe(id);
        const stream = new CaptureStream(await frames(id));
        const expected = async () => ({
          view: history.current(),
          stats: await fixture.stats(history.current()),
          contextTokens: 1024,
        });
        const opening = bytes(await stream.read("snapshot", await expected()));
        const ticks = [];
        for (const suffix of [" continues", " until it is done ✓"]) {
          await commit(async (tx) => {
            const live = await tx.doc(LiveDoc, id);
            const block = present(live.generation?.message?.content[0]);
            if (block.type !== "text") throw new Error("expected a draft text block");
            appendText(block, "text", suffix);
          });
          const next = await stream.read("delta", await expected());
          const { ops } = JSON.parse(next.data) as TranscriptDelta;
          expect(ops).toEqual([
            ["a", ["docs", "pi.live", "generation", "message", "content", 0, "text"], suffix],
          ]);
          ticks.push(bytes(next));
        }
        await stream.close();
        history.detach();
        return { opening, ticks };
      };
      const small = await sample(32, 8);
      const large = await sample(128 * 1024, 64 * 1024);
      expect(large.opening - small.opening).toBeGreaterThanOrEqual(128 * 1024 - 32);
      expect(large.ticks).toEqual(small.ticks);
    } finally {
      await fixture.close();
    }
  });

  test("entry pages reach the history behind Durable's bounded view window", async () => {
    const id = await startRun("first");
    await settled(host, id);
    faux.setResponses(
      Array.from({ length: 51 }, (_, index) => fauxAssistantMessage(`answer ${index}`)),
    );
    for (let index = 0; index < 51; index++) await host.continue(id, `question ${index}`);
    await settled(host, id);

    const transcript = await openTranscript(id);
    const { view } = await transcript.until(
      ({ view }) => view.conversation.id === id && view.entries.length === 50,
    );
    expect(view.entries.at(-1)?.model?.[0]).toMatchObject({
      role: "assistant",
      content: [{ text: "answer 50" }],
    });
    const page = async (maxEntryId: number): Promise<readonly EntryRecord[]> => {
      const response = await app.request(
        `/api/conversations/${id}/entries?maxEntryId=${maxEntryId}&order=descending&limit=50`,
      );
      expect(response.status).toBe(200);
      return ((await response.json()) as { readonly items: readonly EntryRecord[] }).items;
    };
    const earlier = await page(Number(view.before));
    const oldest = earlier.at(-1);
    if (oldest === undefined) throw new Error("no entries before the window");
    const beginning = await page(Number(oldest.id) - 1);
    expect(earlier).toHaveLength(50);
    expect(beginning).toHaveLength(5);
    expect(beginning.at(-1)?.model?.[0]).toMatchObject({ role: "user", content: "first" });
    await transcript.close();
  });

  test("a prompt line completes against the host's filesystem", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "key-complete-"));
    mkdirSync(join(cwd, "src"));
    writeFileSync(join(cwd, "src", "main.ts"), "");
    writeFileSync(join(cwd, "README.md"), "");
    const complete = (text: string, force: boolean) =>
      app.request("/api/complete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd: `~/${relative(homedir(), cwd)}`, text, force }),
      });

    // A forced completion (tab) lists what the directory holds; a typed path narrows it; a line
    // that names nothing answers no suggestions at all.
    expect(await (await complete("sr", true)).json()).toMatchObject({
      prefix: "sr",
      items: [{ value: "src/", label: "src/" }],
    });
    expect(await (await complete("src/", false)).json()).toMatchObject({
      prefix: "src/",
      items: [{ value: "src/main.ts", label: "main.ts" }],
    });
    expect(await (await complete("nothing", false)).json()).toBeNull();
  });

  async function openTranscript(id: number): Promise<TranscriptStream> {
    return new TranscriptStream(await transcriptFrames(app, id));
  }

  /** The transcript list stream, as the client opens it. */
  async function openList(): Promise<Frames> {
    return new Frames((await app.request("/api/conversations")).body as ReadableStream<Uint8Array>);
  }

  /** Resolve once a host's list shows the conversation stopped, needing attention. */
  async function settled(target: Host, id: number): Promise<void> {
    for (
      let i = 0;
      !target.summaries.some((item) => item.id === id && !item.streaming && item.attention);
      i++
    ) {
      if (i > 200) throw new Error("the conversation never stopped for attention");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /** Start a conversation from a prompt, as a client does: the prompt and its directory. */
  async function run(
    prompt: string,
    choice?: { model?: ModelRef; thinkingLevel?: string },
  ): Promise<Response> {
    return app.request("/api/conversations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt, cwd, ...choice }),
    });
  }

  /** Start a conversation from a prompt, then return the created conversation's ID. */
  async function runId(prompt: string): Promise<number> {
    const { conversation } = (await (await run(prompt)).json()) as { conversation: number };
    return conversation;
  }

  /** Start a conversation from a prompt: the ID the creation endpoint returns. */
  async function startRun(prompt: string): Promise<number> {
    faux.setResponses([fauxAssistantMessage("hello")]);
    const { conversation } = (await (await run(prompt)).json()) as { conversation: number };
    return conversation;
  }

  /** Set one role's thinking level, as `/thinking-defaults` does. */
  async function setThinking(role: string, level: string): Promise<Response> {
    return await app.request("/api/thinking", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role, level }),
    });
  }

  /** The available catalog and effective selections, as `/model` reads them. */
  async function getModels(targetApp: Host["app"] = app) {
    return (await (await targetApp.request("/api/models")).json()) as {
      readonly selections: ModelSelections;
      readonly models: readonly ModelInfo[];
    };
  }

  /** Set a target's shortlist, then its default, as independent saves. */
  async function setModels(
    target: ModelTarget,
    scope: readonly ModelRef[],
    defaultRef: ModelRef,
  ): Promise<Response> {
    const saved = await setModelScope(target, scope);
    if (saved.status !== 202) return saved;
    return await setModelDefault(target, defaultRef);
  }

  /** Edit one target's shortlist as a fresh model settings draft. */
  async function setModelScope(target: ModelTarget, scope: readonly ModelRef[]): Promise<Response> {
    const before = (await getModels()).selections[target]?.scope ?? [];
    return editModelScope(target, scopeEdit(before, scope));
  }

  async function editModelScope(target: ModelTarget, edit: ScopeEdit): Promise<Response> {
    return app.request("/api/models/scope", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target, ...edit }),
    });
  }

  /** Point one target's default at an available model. */
  async function setModelDefault(target: ModelTarget, ref: ModelRef): Promise<Response> {
    return app.request("/api/models/default", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ target, provider: ref.provider, modelId: ref.modelId }),
    });
  }

  /** One conversation's role and current model. */
  async function conversationModelsOf(id: number): Promise<{
    readonly role: string;
    readonly model: ModelRef;
  }> {
    return (await (await app.request(`/api/conversations/${id}/models`)).json()) as {
      readonly role: string;
      readonly model: ModelRef;
    };
  }

  /** Switch one conversation's model. */
  async function switchModel(id: number, ref: ModelRef): Promise<Response> {
    return app.request(`/api/conversations/${id}/model`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: ref.provider, modelId: ref.modelId }),
    });
  }

  /** Change thinking for the model shown in the picker. */
  async function changeThinking(id: number, model: ModelRef, level: string): Promise<Response> {
    return app.request(`/api/conversations/${id}/thinking`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, level }),
    });
  }

  /** Step one conversation through its target's shortlist. */
  async function cycleModel(id: number, direction: "forward" | "backward"): Promise<Response> {
    return app.request(`/api/conversations/${id}/model/cycle`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ direction }),
    });
  }

  /** Fork a conversation at an entry, or empty without one. */
  async function fork(id: number, at?: number): Promise<number> {
    const response = await app.request(`/api/conversations/${id}/fork`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(at === undefined ? {} : { at }),
    });
    expect(response.status).toBe(202);
    return ((await response.json()) as { conversation: number }).conversation;
  }

  /** One conversation's agent doc, read the way the transcript stream reads it. */
  async function agentOf(id: number, target = host): Promise<AgentState | undefined> {
    const watch = await target.watch(id);
    if (watch === undefined) throw new Error(`no conversation #${id}`);
    const agent = watch.value.docs["pi.agent"] as AgentState | undefined;
    await watch.stop();
    return agent;
  }

  /** The ID of the conversation a summary titles. */
  function idOf(listed: readonly Summary[], title: string): number {
    const summary = listed.find((candidate) => candidate.title === title);
    if (summary === undefined) throw new Error(`no conversation titled ${title}`);
    return summary.id;
  }

  /** Resolve with a conversation's history once its newest answer says `text`: an answer entry
   * commits just after the run's stop, so the list alone cannot say the run is written. */
  async function answered(id: number, text: string): Promise<readonly EntryRecord[]> {
    for (let i = 0; ; i++) {
      const items = (await host.entries(id, { order: "ascending" }, 100)).items;
      const answer = items.filter(({ kind }) => kind === "pi.assistant").at(-1)?.model?.[0];
      if (answer?.role === "assistant" && contentText(answer.content).includes(text)) return items;
      if (i > 200) throw new Error(`the conversation never answered ${text}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /** A held answer: some task asks for it (`asked`, so the test knows the queue slot is taken),
   * then waits for its release. */
  function held(text: string): {
    readonly step: FauxResponseStep;
    readonly asked: Promise<void>;
    readonly release: () => void;
  } {
    let asked!: () => void;
    let release!: () => void;
    const arrived = new Promise<void>((resolve) => (asked = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const step: FauxResponseStep = async () => {
      asked();
      await gate;
      return fauxAssistantMessage(text);
    };
    return { step, asked: arrived, release };
  }
});

function draft(
  content: string | ReturnType<typeof fauxText>[],
  stopReason: "pending" | "stop" = "pending",
) {
  return {
    role: "assistant" as const,
    api: "openai-completions" as const,
    content: typeof content === "string" ? [fauxText(content)] : content,
    timestamp: 2,
    stopReason,
    provider: flash.provider,
    model: flash.modelId,
    usage,
  };
}
