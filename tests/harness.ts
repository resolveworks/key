// Test support in durable's own shape: a setup of one process's lifetime objects, a function that
// opens that process from it, and small free helpers beside them. The API under test is called at
// the call site.
import { inspect } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type AssistantMessage,
  createModels,
  type FauxProviderHandle,
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type JsonObject,
  type Message,
  type Models,
  type Usage,
} from "@earendil-works/pi-ai";
import { groqProvider } from "@earendil-works/pi-ai/providers/groq";
import {
  type ConversationId,
  createRegistry,
  type EntryRecord,
  Harness,
  MemoryStorage,
  type Registry,
  type Storage,
  type Submission,
  type TaskId,
  type TaskRecord,
} from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { afterEach, expect, vi } from "vitest";
import { Agents } from "../src/agents.ts";
import { Host } from "../src/host.ts";
import { ModelDefaultsDoc } from "../src/models.ts";
import { CONVERSATION_TASK, type ConversationTaskInput, keySystem } from "../src/system.ts";
import { FakeEnv, fakeGit, REPO } from "./git.ts";

const context = BACKGROUND_CONTEXT;

/** The faux provider's default model, the one every conversation here runs. */
export const MODEL = { provider: "faux", modelId: "faux-1" } as const;

/** Every failure a Harness reported in this test's process: one afterEach fails a test that hid one, in
 * every file, however that file opened its harness. */
const reports: unknown[] = [];

afterEach(() => {
  const faults = reports.splice(0).map((report) => inspect(report, { depth: 4 }));
  if (faults.length > 0) throw new Error(`harness reported failures:\n${faults.join("\n\n")}`);
});

/** What a host process carries across a restart: its provider, models, and registry. */
export type KeySetup = {
  readonly faux: FauxProviderHandle;
  readonly models: Models;
  readonly registry: Registry;
};

export function keySetup(): KeySetup {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(CodingTools);
  registry.install(keySystem(fakeGit));
  registry.install(Agents);
  return { faux, models, registry };
}

export { CONVERSATION_TASK };

/** Open one host process's Harness over `storage`; closing it and opening another on the same setup is a restart. */
export async function openKey(
  storage: Storage,
  setup: KeySetup,
  env: FakeEnv = new FakeEnv(),
): Promise<Harness> {
  const harness = await Harness.open(
    storage,
    {
      models: setup.models,
      registry: setup.registry,
      env: () => env,
      onReport: (error) => reports.push(error),
    },
    context,
  );
  // Every cascade child runs the faux model, as a host whose defaults are set does.
  await harness.commit(async (tx) => {
    (await tx.doc(ModelDefaultsDoc)).child = { ...MODEL };
  }, context);
  return harness;
}

/** In-memory storage a second host process can open again: the records outlive the Session that wrote them. */
export class ReopenableStorage extends MemoryStorage {
  reopen(): this {
    (this as unknown as { closed: boolean }).closed = false;
    return this;
  }
}

/** A host's sandbox: these tests never run the daemon, so it declares nothing. */
const sandbox = { mount: [], env: {} };

/** The model a host test sets as both defaults: the faux provider's reasoning model. */
const flash = { provider: "deepseek", modelId: "deepseek-flash" } as const;

/** What one host process runs on: the models it serves and the storage it keeps. */
export type HostSetup = {
  readonly models: Models;
  readonly storage: Storage;
};

/** What a host test serves: `faux`'s models, and groq registered but unconfigured. */
export function hostSetup(
  faux: FauxProviderHandle,
  storage: Storage = new MemoryStorage(),
): HostSetup {
  const models = createModels();
  models.setProvider(faux.provider);
  models.setProvider(groqProvider());
  return { models, storage };
}

/** Open one host process on no port over its setup's storage; `defaults` sets both model defaults
 * before it serves. Closing it and opening another on the same setup is a restart. */
export async function openHost(
  setup: HostSetup,
  options: { readonly defaults?: boolean } = {},
): Promise<Host> {
  const host = new Host({
    models: setup.models,
    storage: setup.storage,
    extensions: [CodingTools, keySystem(fakeGit), Agents],
    port: 0,
    hostname: "127.0.0.1",
    manifest: sandbox,
  });
  await host.open();
  if (options.defaults ?? true) {
    await host.setModelDefault("conversation", flash);
    await host.setModelDefault("child", flash);
  }
  return host;
}

/** Start one prompt directly in a new ownerless conversation and let the scheduler take it up: the
 * submission it will answer and the conversation it opened. */
export async function run(
  harness: Harness,
  prompt: string,
): Promise<{ readonly submission: Submission; readonly conversation: ConversationId }> {
  const conversation = await harness.createConversation(
    { ownership: { kind: "ownerless" }, agent: { model: MODEL, cwd: REPO } },
    context,
  );
  const submission = await conversation.submit({ type: "input", content: prompt }, context);
  harness.resume();
  return { submission, conversation: conversation.id };
}

export type ConversationTaskRecord = TaskRecord<ConversationTaskInput, unknown, string>;

/** Every conversation task committed so far, in ID order. */
export async function cascade(harness: Harness): Promise<readonly ConversationTaskRecord[]> {
  const records: ConversationTaskRecord[] = [];
  await harness.commit(async (tx) => {
    const page = await tx.scanTasks({ kind: CONVERSATION_TASK }, 256);
    if (page.next !== undefined) throw new Error("cascade: more than one page of tasks");
    records.push(...(page.items as unknown as ConversationTaskRecord[]));
  }, context);
  return records;
}

/** The conversation a child or successor task owns. */
export async function conversationOf(harness: Harness, task: TaskId): Promise<ConversationId> {
  let found: ConversationId | undefined;
  await vi.waitFor(
    async () => {
      const { items } = await harness.commit((tx) => tx.scanConversations({}, 1000), context);
      found = items.find((item) => item.owner?.taskId === task)?.id;
      expect(found).toBeDefined();
    },
    { interval: 5 },
  );
  return found as ConversationId;
}

/** The entries a conversation holds, in order. */
export async function entries(
  harness: Harness,
  id: ConversationId,
): Promise<readonly EntryRecord[]> {
  const conversation = await harness.conversation(id, context);
  if (conversation === undefined) throw new Error(`no conversation #${id}`);
  return (await conversation.context(context)).entries;
}

/** Interrupt a task as the host does: abort the current work of its conversation. */
export async function interrupt(harness: Harness, task: TaskId): Promise<void> {
  const conversation = await harness.conversation(await conversationOf(harness, task), context);
  if (conversation === undefined) throw new Error(`no conversation of task ${task}`);
  await conversation.abort(context);
}

/** One transcript entry a test builds by hand: the record a view renders, nothing stored. */
export function entry(id: number, kind: string, model?: readonly Message[]): EntryRecord {
  return {
    id: id as EntryRecord["id"],
    conversationId: 1 as EntryRecord["conversationId"],
    kind,
    model,
  };
}

/** A user entry: the text the human typed. */
export function user(id: number, text: string): EntryRecord {
  return entry(id, "pi.user", [{ role: "user", content: text, timestamp: 0 }]);
}

/** An answer that cost nothing. */
export const usage: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** An assistant entry: what it said, the model that said it, and how its turn ended. */
export function answer(
  id: number,
  content: AssistantMessage["content"],
  options: { readonly model?: string; readonly stopReason?: AssistantMessage["stopReason"] } = {},
): EntryRecord {
  return entry(id, "pi.assistant", [
    {
      role: "assistant",
      content,
      api: "openai-completions",
      provider: "faux",
      model: options.model ?? "faux-1",
      usage,
      stopReason: options.stopReason ?? "stop",
      timestamp: 0,
    },
  ]);
}

/** A tool call, as the assistant entry that makes it. */
export function call(id: number, name: string, args: JsonObject, callId = "c1"): EntryRecord {
  return answer(id, [{ type: "toolCall", id: callId, name, arguments: args }], {
    stopReason: "toolUse",
  });
}

/** A tool result: what its call answered, and whether the call failed. */
export function result(
  id: number,
  name: string,
  text: string,
  options: {
    readonly details?: JsonObject;
    readonly isError?: boolean;
    readonly callId?: string;
  } = {},
): EntryRecord {
  return entry(id, "pi.tool-result", [
    {
      role: "toolResult",
      toolCallId: options.callId ?? "c1",
      toolName: name,
      content: [{ type: "text", text }],
      isError: options.isError ?? false,
      timestamp: 0,
      ...(options.details === undefined ? {} : { details: options.details }),
    },
  ]);
}

/** One answer: the children it calls, then the text its turn ends with. */
export function turn(text: string, children: readonly string[] = []) {
  return fauxAssistantMessage(
    [
      ...children.map((name) =>
        fauxToolCall("delegate_implementation", { name, prompt: `task for ${name}` }),
      ),
      fauxText(text),
    ],
    { stopReason: children.length === 0 ? "stop" : "toolUse" },
  );
}

/** All user text in a model request, used to route concurrent conversations in a scripted model. */
export function requestText(messages: readonly Message[]): string {
  return messages
    .flatMap((message) => {
      if (message.role !== "user") return [];
      if (typeof message.content === "string") return [message.content];
      return message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
    })
    .join("\n");
}

/** Route on a child's prompt or a successor's handoff, not its attached child tasks. */
export function route(
  parent: FauxResponseStep,
  children: Readonly<Record<string, FauxResponseStep>>,
): FauxResponseStep {
  return (request, options, state, model) => {
    const text = requestText(request.messages);
    const prompt = text.match(/<handoff>\n([\s\S]*?)\n<\/handoff>/)?.[1] ?? text;
    const key = Object.keys(children).find((candidate) => prompt.includes(candidate));
    const step = key === undefined ? parent : children[key];
    return typeof step === "function" ? step(request, options, state, model) : step;
  };
}

/** A faux response that never answers: the run stays mid-generation until its request is aborted. */
export function unanswered(): { readonly step: FauxResponseStep; readonly reached: Promise<void> } {
  let reached!: () => void;
  const arrived = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const step: FauxResponseStep = (_context, options) =>
    new Promise((_resolve, reject) => {
      reached();
      const signal = options?.signal;
      if (signal === undefined) throw new Error("faux: the request has no abort signal");
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  return { step, reached: arrived };
}
