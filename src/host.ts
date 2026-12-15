// The host: one process owns the Session on SQLite and serves the transcripts over HTTP+SSE.
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type AuthType,
  clampThinkingLevel,
  contentText,
  getSupportedThinkingLevels,
  type Models,
  type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import {
  type AgentChange,
  AgentDoc,
  type AgentState,
  type CommitChange,
  type CommitObservation,
  type ConversationId,
  type ConversationRecord,
  type ConversationView,
  type Cursor,
  configure,
  createRegistry,
  defineEntry,
  defineExtension,
  defineTask,
  type EntryId,
  type EntryQuery,
  type EntryRecord,
  type Extension,
  Harness,
  InboxDoc,
  type JsonObject,
  LiveDoc,
  type ModelRef,
  type Page,
  type SessionDocToken,
  type Storage,
  type SubmissionRecord,
  type Tx,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { localDaemon } from "@earendil-works/pi-env";
import { type AutocompleteSuggestions, CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import { type ServerType, serve } from "@hono/node-server";
import type { Hono } from "hono";
import { Agents } from "./agents.ts";
import { api } from "./api.ts";
import { FileCredentialStore } from "./auth.ts";
import { authFile, bind, dataDir, port, sessionFile } from "./config.ts";
import { hostPath } from "./cwd.ts";
import { contextTokens as activeContextTokens, type Stats } from "./footer.ts";
import { answer, git } from "./git.ts";
import { LoginSession, type ProviderInfo } from "./login.ts";
import {
  applyScopeEdit,
  availableModelKeys,
  effectiveSelection,
  effectiveSelections,
  type ModelConfiguration,
  type ModelInfo,
  ModelPreferencesDoc,
  type ModelSelections,
  type ModelTarget,
  modelConfiguration,
  modelDefault,
  modelKey,
  modelName,
  modelTarget,
  nextInScope,
  type Role,
  requireAvailable,
  requireThinkingLevel,
  resolveModel,
  type ScopeEdit,
} from "./models.ts";
import { loadSandboxManifest, type SandboxManifest, sandboxEnv } from "./sandbox.ts";
import {
  AGENT_INSTRUCTIONS,
  delegationOf,
  keySystem,
  RESEARCHER_INSTRUCTIONS,
  rootTools,
} from "./system.ts";
import { DEFAULT_THINKING_LEVEL, type ThinkingDefaults, ThinkingDefaultsDoc } from "./thinking.ts";

/** The host's key, its git bound to the real one. */

const context = BACKGROUND_CONTEXT;
const SCAN_PAGE_SIZE = 256;

// A pending input at the marker can settle after it, even when the outcome appends no entry.
const AckEntry = defineEntry<boolean>("key.ack");

// Durable admits input to an existing conversation, not one created in that same commit.
const OpeningPrompt = defineTask<string, { phase: "admit" }, null>({
  name: "key.opening-prompt",
  version: 1,
  initial: () => ({ phase: "admit" }),
  phases: {
    async admit(task, runtime, context) {
      const root = await runtime.conversation(runtime.conversationId, context);
      if (root === undefined) throw new Error(`no conversation #${runtime.conversationId}`);
      await runtime.commit(async (tx) => {
        await root.admit(tx, { type: "input", content: task.input });
        return { status: "terminal", outcome: { status: "completed", result: null } };
      }, context);
    },
  },
  abort: (_task, runtime, context) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

type RootOptions = {
  readonly prompt: string;
  readonly cwd: string;
  readonly model?: ModelRef;
  readonly thinkingLevel?: ModelThinkingLevel;
};

/** What the host runs on, resolved before the host is constructed. */
export type HostOptions = {
  readonly models: Models;
  readonly storage: Storage;
  readonly extensions: readonly Extension[];
  readonly port: number;
  /** The interface the server listens on: `KEY_BIND`, every interface by default. */
  readonly hostname: string;
  /** The declared mounts every conversation's sandbox gets. */
  readonly manifest: SandboxManifest;
};

/** One box's defaults: the configured session, pi's models, and the declared sandbox. */
export async function production(): Promise<HostOptions> {
  const manifest = loadSandboxManifest();
  const models = builtinModels({ credentials: new FileCredentialStore(authFile()) });
  mkdirSync(dataDir(), { recursive: true });
  return {
    models,
    manifest,
    storage: await openNodeSqliteStorage(sessionFile()),
    extensions: [CodingTools, keySystem(git, models), rootTools(git), Agents],
    port: port(),
    hostname: bind(),
  };
}

/** One line in the transcript picker: a conversation, what the row calls it, and where it runs. */
export type Summary = {
  readonly id: number;
  /** A root's first prompt line, or a delegation's description. */
  readonly title: string;
  /** What it is: a root, or the tool that owns it. */
  readonly role: Role;
  /** The directory this conversation runs in, unset until the conversation is configured. */
  readonly cwd?: string;
  /** Steps below the root conversation: 0 for a root. */
  readonly depth: number;
  /** This conversation's own run is in flight. */
  readonly streaming: boolean;
  /** A top-level result is awaiting acknowledgment. */
  readonly attention: boolean;
};

export class Host {
  #harness!: Harness;
  #listed = new Map<ConversationId, ListedConversation>();
  #observation!: CommitObservation;
  #published = Promise.resolve();
  #summaries: readonly Summary[] = [];
  #server!: ServerType;
  readonly #app = api(this);
  #listeners = new Set<(summaries: readonly Summary[]) => void>();
  #login?: LoginSession;
  #options: HostOptions;
  /** This host process's private tmp root: a conversation's `/tmp` lives below it, only as long as
   * the host. */
  #tmp = mkdtempSync(join(tmpdir(), "key-tmp-"));

  constructor(options: HostOptions) {
    this.#options = options;
  }

  /** The transcript list as it stands right now. */
  get summaries(): readonly Summary[] {
    return this.#summaries;
  }

  /** Subscribe to every later transcript list; the returned function unsubscribes. */
  onSummaries(listener: (summaries: readonly Summary[]) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** One conversation's live view, when the conversation exists. */
  async watch(id: number) {
    const conversation = await this.#harness.conversation(id as ConversationId, context);
    return conversation?.watch(context);
  }

  /** Page the raw history behind a view's bounded window. */
  async entries(
    id: number,
    query: Omit<EntryQuery, "conversationId">,
    limit: number,
  ): Promise<Page<EntryRecord, Cursor>> {
    const conversation = await this.#conversation(id as ConversationId);
    return conversation.entries(query, limit, undefined, context);
  }

  /** The active context at the frame's tail, even if another entry has landed since. */
  async contextTokens(id: number, at?: EntryId): Promise<number> {
    const conversation = await this.#conversation(id as ConversationId);
    return activeContextTokens(await conversation.context(context, { at }));
  }

  /** The available catalog and each target's effective model selection. */
  async modelSettings(): Promise<{
    readonly selections: ModelSelections;
    readonly models: readonly ModelInfo[];
  }> {
    const [models, preferences, thinking] = await Promise.all([
      this.#options.models.getAvailable(),
      this.#stored(ModelPreferencesDoc),
      this.thinkingDefaults(),
    ]);
    return {
      selections: effectiveSelections(preferences, availableModelKeys(models)),
      models: models.map((model) => ({
        provider: model.provider,
        id: model.id,
        name: model.name,
        contextWindow: model.contextWindow,
        thinkingLevel: clampThinkingLevel(model, thinking.root),
        thinkingLevels: getSupportedThinkingLevels(model),
      })),
    };
  }

  /** The thinking target new conversations of each role start with. */
  async thinkingDefaults(): Promise<Required<ThinkingDefaults>> {
    const defaults = await this.#stored(ThinkingDefaultsDoc);
    return {
      root: defaults.root ?? DEFAULT_THINKING_LEVEL,
      worker: defaults.worker ?? DEFAULT_THINKING_LEVEL,
      researcher: defaults.researcher ?? DEFAULT_THINKING_LEVEL,
    };
  }

  /** Set one role's target; each conversation clamps it to what its model supports. */
  async setThinkingDefault(role: Role, level: ModelThinkingLevel): Promise<void> {
    await this.#harness.commit(async (tx) => {
      (await tx.doc(ThinkingDefaultsDoc))[role] = level;
    }, context);
  }

  /** Edit the saved shortlist without overwriting choices absent from the draft. */
  async editModelScope(target: ModelTarget, edit: ScopeEdit): Promise<void> {
    const available = await this.#catalog();
    for (const ref of edit.add) requireAvailable(this.#options.models, available, ref);
    await this.#harness.commit(async (tx) => {
      const preferences = await tx.doc(ModelPreferencesDoc);
      const current = preferences[target];
      const scope = applyScopeEdit(current?.scope ?? [], edit);
      preferences[target] = { ...current, scope: scope.map((ref) => ({ ...ref })) };
    }, context);
  }

  /** Point one target's default at an available model; its shortlist is left alone. */
  async setModelDefault(target: ModelTarget, ref: ModelRef): Promise<void> {
    const catalog = await this.#catalog();
    requireAvailable(this.#options.models, catalog, ref);
    await this.#harness.commit(async (tx) => {
      const selections = await tx.doc(ModelPreferencesDoc);
      const current = selections[target] ?? { scope: [] };
      selections[target] = { ...current, default: { ...ref } };
    }, context);
  }

  /** Every provider `/login` can configure, with what it offers and whether it is set up. */
  async providers(): Promise<readonly ProviderInfo[]> {
    const models = this.#options.models;
    return Promise.all(
      [...models.getProviders()]
        .sort((left, right) => left.name.localeCompare(right.name))
        .map(async (provider) => {
          const { apiKey, oauth } = provider.auth;
          return {
            id: provider.id,
            name: provider.name,
            apiKey:
              apiKey === undefined
                ? undefined
                : { name: apiKey.name, login: apiKey.login !== undefined },
            oauth:
              oauth === undefined
                ? undefined
                : {
                    name: oauth.name,
                    label: oauth.loginLabel,
                    login: true,
                    subscription: oauth.isSubscription === true,
                  },
            status: await models.checkAuth(provider.id),
          };
        }),
    );
  }

  /** Begin a login the client follows; a new one cancels whatever was still waiting. */
  startLogin(providerId: string, type: AuthType): void {
    const models = this.#options.models;
    const provider = models.getProvider(providerId);
    if (provider === undefined) throw new Error(`unknown provider: ${providerId}`);
    const method = type === "oauth" ? provider.auth.oauth : provider.auth.apiKey;
    if (method?.login === undefined)
      throw new Error(`${provider.name} does not support ${type} login`);
    this.#login?.abort();
    this.#login = new LoginSession(models, provider, type);
    this.#login.start();
  }

  /** The login the client is following, if any. */
  get login(): LoginSession | undefined {
    return this.#login;
  }

  /** A conversation's role and current model, from its ownership and the agent document. */
  async conversationModels(id: number): Promise<{ role: Role; model: ModelRef }> {
    const conversationId = id as ConversationId;
    return this.#harness.commit(
      async (tx) => ({
        role: await this.#roleOf(tx, conversationId),
        model: await this.#currentModel(tx, conversationId),
      }),
      context,
    );
  }

  /** Switch a conversation's model to any available one, restoring its role's thinking target. */
  async setConversationModel(id: number, ref: ModelRef): Promise<ModelConfiguration> {
    requireAvailable(this.#options.models, await this.#catalog(), ref);
    const conversationId = id as ConversationId;
    return this.#harness.commit(async (tx) => {
      const role = await this.#roleOf(tx, conversationId);
      const configuration = await modelConfiguration(tx, this.#options.models, ref, role);
      await configure(tx, conversationId, configuration);
      return configuration;
    }, context);
  }

  /** Step a conversation to the next or previous model in its target's live shortlist. */
  async cycleConversationModel(
    id: number,
    direction: "forward" | "backward",
  ): Promise<ModelConfiguration> {
    const catalog = await this.#catalog();
    const conversationId = id as ConversationId;
    return this.#harness.commit(async (tx) => {
      const role = await this.#roleOf(tx, conversationId);
      const target = modelTarget(role);
      const { scope } = effectiveSelection((await tx.doc(ModelPreferencesDoc))[target], catalog);
      const next = nextInScope(scope, await this.#currentModel(tx, conversationId), direction);
      const configuration = await modelConfiguration(tx, this.#options.models, next, role);
      await configure(tx, conversationId, configuration);
      return configuration;
    }, context);
  }

  /** Change thinking only if the model the client picked the level for is still current. */
  async setConversationThinking(
    id: number,
    expectedModel: ModelRef,
    level: ModelThinkingLevel,
  ): Promise<void> {
    const conversationId = id as ConversationId;
    await this.#harness.commit(async (tx) => {
      const model = await this.#currentModel(tx, conversationId);
      if (modelKey(model) !== modelKey(expectedModel))
        throw new Error(
          `conversation #${id} now uses ${modelName(model)}, not ${modelName(expectedModel)}`,
        );
      requireThinkingLevel(this.#options.models, model, level);
      await configure(tx, conversationId, { thinkingLevel: level });
    }, context);
  }

  /** What a view cannot say: the branch and the context window. */
  async stats(view: ConversationView): Promise<Stats> {
    const agent = view.docs["pi.agent"] as AgentState | undefined;
    if (agent?.model === undefined)
      throw new Error(`conversation ${view.conversation.id} has no model`);
    const model = resolveModel(this.#options.models, agent.model);
    const branch = await branchOf(agent.cwd);
    return {
      ...(branch === undefined ? {} : { branch }),
      contextWindow: model.contextWindow,
    };
  }

  /** The host's HTTP surface, in-process: `app.request()` answers without a port. */
  get app(): Hono {
    return this.#app;
  }

  /** Start task scheduling. Idempotent, so `listen` resumes again without harm. */
  resume(): void {
    this.#harness.resume();
  }

  async open(): Promise<void> {
    const registry = createRegistry();
    for (const extension of this.#options.extensions) registry.install(extension);
    registry.install(defineExtension({ name: "key-host", tasks: [OpeningPrompt] }));
    this.#harness = await Harness.open(
      this.#options.storage,
      {
        models: this.#options.models,
        registry,
        env: async (target, context) => {
          // A conversation without a root is a bug to surface, not to paper over.
          if (target.cwd === undefined)
            throw new Error(`conversation ${target.conversationId} has no cwd`);
          const agent = await target.read.snapshot(AgentDoc, target.conversationId, context);
          return sandboxEnv(
            target.conversationId,
            target.cwd,
            localDaemon(),
            this.#options.manifest,
            context,
            {
              tmp: this.#tmp,
              readOnly: agent?.instructions === RESEARCHER_INSTRUCTIONS,
            },
          );
        },
        onReport: (report) => console.error("key:", report),
      },
      context,
    );

    await this.#reconcile();
    await this.#publish();
    // Durable forbids Session calls inside the observer. Process commits in order outside it.
    this.#observation = this.#harness.observeCommits({
      advance: ({ changes }) => {
        this.#published = this.#published.then(() => this.#refresh(changes));
      },
      end: () => {},
    });
  }

  /** One conversation, or the loud failure of an id that names none. */
  async #conversation(id: ConversationId) {
    const conversation = await this.#harness.conversation(id, context);
    if (conversation === undefined) throw new Error(`no conversation #${id}`);
    return conversation;
  }

  /** The keys of authenticated models a stored ref may name. */
  async #catalog(): Promise<ReadonlySet<string>> {
    return availableModelKeys(await this.#options.models.getAvailable());
  }

  async #currentModel(tx: Tx, id: ConversationId): Promise<ModelRef> {
    const { model } = await tx.doc(AgentDoc, id);
    if (model === undefined) throw new Error(`conversation #${id} has no model`);
    return { ...model };
  }

  /** A conversation's role from its owner: the root is ownerless, children their delegation. */
  async #roleOf(tx: Tx, id: ConversationId): Promise<Role> {
    const conversation = await tx.conversation(id);
    if (conversation === undefined) throw new Error(`no conversation #${id}`);
    if (conversation.owner === undefined) return "root";
    const delegation = await delegationOf(tx, conversation.owner.taskId);
    if (delegation === undefined)
      throw new Error(`conversation #${id} is neither a root nor a delegation`);
    return delegation.kind;
  }

  /** A document's stored value, exactly as its command left it, or what it starts as. */
  async #stored<T extends JsonObject>(doc: SessionDocToken<T>): Promise<T> {
    return (await this.#harness.snapshot(doc, context)) ?? doc.definition.initial();
  }

  /** The prompt's path completions, answered from the host's own filesystem. */
  complete(
    cwd: string,
    text: string,
    force: boolean,
    signal: AbortSignal,
  ): Promise<AutocompleteSuggestions | null> {
    const provider = new CombinedAutocompleteProvider([], hostPath(cwd));
    return provider.getSuggestions([text], 0, text.length, { signal, force });
  }

  async #createRoot(
    tx: Tx,
    catalog: ReadonlySet<string>,
    { cwd: path, model: requested, thinkingLevel, prompt }: RootOptions,
  ) {
    if (thinkingLevel !== undefined && requested === undefined)
      throw new Error("thinkingLevel requires a model");
    const cwd = hostPath(path);
    if (!statSync(cwd).isDirectory()) throw new Error(`not a directory: ${cwd}`);
    const { models } = this.#options;
    if (requested !== undefined) requireAvailable(models, catalog, requested);
    const model =
      requested ??
      modelDefault("root", effectiveSelection((await tx.doc(ModelPreferencesDoc)).root, catalog));
    const configuration = await modelConfiguration(tx, models, model, "root", thinkingLevel);
    const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });
    await configure(tx, id, { ...configuration, cwd, instructions: AGENT_INSTRUCTIONS });
    // A new root counts as work even before Durable can admit its first input.
    const opening = await tx.createTask(OpeningPrompt, prompt, {
      ownership: { kind: "conversation" },
      conversationId: id,
    });
    return { conversation: id, ...configuration, opening };
  }

  async createConversation(options: RootOptions) {
    const catalog = await this.#catalog();
    const { opening, ...root } = await this.#harness.commit(
      (tx) => this.#createRoot(tx, catalog, options),
      context,
    );
    const { outcome } = (await this.#harness.waitForTask(opening, context)).state;
    if (outcome.status !== "completed") throw new Error(JSON.stringify(outcome));
    return root;
  }

  /** Fork a conversation at an entry: an independent root that inherits the history up to and
   * including that entry, with the agent as it stood there. Without an entry the fork starts empty,
   * carrying the agent as it stands now. The source keeps running as it was. */
  async fork(conversationId: number, at?: EntryId): Promise<number> {
    const id = conversationId as ConversationId;
    const conversation = await this.#conversation(id);
    const ownership = { kind: "ownerless" } as const;
    const fork =
      at === undefined
        ? await this.#harness.createConversation(
            {
              ownership,
              init: async (tx, created) => {
                await configure(tx, created, await this.#agentOf(tx, id));
              },
            },
            context,
          )
        : await conversation.fork(at, { ownership }, context);
    await this.#publish([fork.id]);
    return fork.id;
  }

  /** A conversation's stored agent as a creating conversation takes it: the choices whose
   * create-option shape matches the document's — extensions and tools are stored by name, created
   * by object — so an empty fork keeps its source's model, directory, thinking, and instructions. */
  async #agentOf(tx: Tx, id: ConversationId): Promise<AgentChange> {
    const { model, thinkingLevel, instructions, cwd, maxTurns } = await tx.doc(AgentDoc, id);
    return {
      model: model === undefined ? undefined : { ...model },
      thinkingLevel,
      instructions,
      cwd,
      maxTurns,
    };
  }

  /** Admit the reply and acknowledge the old result together so proposals never see an idle gap. */
  async continue(conversationId: number, prompt: string): Promise<void> {
    const id = conversationId as ConversationId;
    const conversation = await this.#conversation(id);
    await this.#harness.commit(async (tx) => {
      const { run } = await tx.doc(LiveDoc, id);
      const acknowledge =
        run === undefined &&
        (await tx.conversation(id))?.owner === undefined &&
        (await hasAttention(tx, this.#options.storage, id));
      await conversation.admit(tx, { type: "input", content: prompt, whenBusy: "steer" });
      if (acknowledge) await appendAck(tx, id);
    }, context);
  }

  /** Take queued messages back without interrupting the run. */
  async dequeue(conversationId: number): Promise<string[]> {
    const { id } = await this.#conversation(conversationId as ConversationId);
    const inbox = await this.#harness.snapshot(InboxDoc, id, context);
    const messages: string[] = [];
    for (const item of inbox?.items ?? []) {
      if (item.mode === "write") continue;
      if ((await this.#harness.abortSubmission(item.id, context, id)) === "aborted") {
        messages.push(contentText(item.content));
      }
    }
    return messages;
  }

  /** Interrupt current work, including foreground children. */
  async interrupt(conversationId: number): Promise<void> {
    const conversation = await this.#conversation(conversationId as ConversationId);
    await conversation.abort(context);
  }

  async acknowledge(conversationId: number): Promise<void> {
    const id = conversationId as ConversationId;
    await this.#harness.commit(async (tx) => {
      if (!(await tx.conversation(id))) throw new Error(`no conversation #${id}`);
      await appendAck(tx, id);
    }, context);
    await this.#published;
  }

  /** A settlement or acknowledgment tells us where to look, not whether to propose. On
   * startup check every known directory, including work that settled before a crash. */
  async #reconcile(ids?: Iterable<ConversationId>): Promise<void> {
    await this.#harness.commit(async (tx) => {
      const directories = new Set<string>();
      for await (const { id } of conversations(tx, ids)) {
        // Most terminal tasks are just one step of an ongoing run.
        if ((await tx.doc(LiveDoc, id)).run !== undefined) continue;
        const { cwd } = await tx.doc(AgentDoc, id);
        if (cwd !== undefined) directories.add(cwd);
      }
      const idle = new Map<string, string>();
      for (const cwd of directories) {
        const file = join(cwd, ".key/propose.md");
        const instructions = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (instructions !== undefined) idle.set(cwd, instructions);
      }
      if (!idle.size) return;

      for (const status of ["pending", "running", "waiting", "sleeping", "completing"] as const) {
        for await (const task of scan((cursor) =>
          tx.scanTasks({ status }, SCAN_PAGE_SIZE, cursor),
        )) {
          const { cwd } = await tx.doc(AgentDoc, task.conversationId);
          if (cwd !== undefined) idle.delete(cwd);
          if (!idle.size) return;
        }
      }
      for await (const { id, owner } of scan((cursor) =>
        tx.scanConversations({ order: "descending" }, SCAN_PAGE_SIZE, cursor),
      )) {
        if (owner !== undefined) continue;
        const { cwd } = await tx.doc(AgentDoc, id);
        if (cwd === undefined || !idle.has(cwd)) continue;
        if (await hasAttention(tx, this.#options.storage, id)) idle.delete(cwd);
        if (!idle.size) return;
      }

      const catalog = await this.#catalog();
      for (const [cwd, instructions] of idle) {
        const prompt = [
          "Propose next work for this project",
          "Propose work for the user to review; do not implement it or start implementation.",
          "Instructions from .key/propose.md:",
          instructions,
        ].join("\n\n");
        await this.#createRoot(tx, catalog, { cwd, prompt });
      }
    }, context);
  }

  /** Roots appear with their first input; forks publish explicitly. */
  async #refresh(changes: readonly CommitChange[]): Promise<void> {
    const ids = new Set<ConversationId>();
    const settled = new Set<ConversationId>();
    for (const change of changes) {
      if (change.type === "task" && change.value.state.status === "terminal") {
        settled.add(change.value.conversationId);
      } else if (change.type === "entry" && AckEntry.is(change.value)) {
        settled.add(change.value.conversationId);
        ids.add(change.value.conversationId);
      } else if (change.type === "conversation" && change.value.owner !== undefined) {
        ids.add(change.value.id);
      } else if (change.type === "submission" && change.value.type === "input") {
        const { conversationId, entry } = change.value;
        if (entry === undefined) continue;
        if (needsAck(change.value) || !this.#listed.get(conversationId)?.title)
          ids.add(conversationId);
      } else if (change.type === "document" && change.kind === "change") {
        const { conversationId, record, value } = change;
        if (conversationId === undefined) continue;
        const row = this.#listed.get(conversationId);
        if (record.kind === LiveDoc.definition.kind) {
          const streaming = value.run !== undefined;
          if (streaming !== (row?.streaming ?? false)) ids.add(conversationId);
        }
        if (record.kind === AgentDoc.definition.kind && row && row.cwd !== value.cwd)
          ids.add(conversationId);
      }
    }
    if (ids.size > 0) await this.#publish(ids);
    if (settled.size > 0) await this.#reconcile(settled);
  }

  /** Only startup reads the whole store. Keep the owner edges for ordering, not on the wire. */
  async #publish(ids?: Iterable<ConversationId>): Promise<void> {
    const updates = await this.#harness.commit(async (tx) => {
      const rows: ListedConversation[] = [];
      for await (const { id, owner } of conversations(tx, ids)) {
        const delegation = owner && (await delegationOf(tx, owner.taskId));
        if (owner && !delegation) continue;
        const live = await tx.doc(LiveDoc, id);
        rows.push({
          id,
          owner,
          role: delegation?.kind ?? "root",
          title: delegation?.description ?? (await opening(tx, id)),
          cwd: (await tx.doc(AgentDoc, id)).cwd,
          streaming: live.run !== undefined,
          attention: !owner && (await hasAttention(tx, this.#options.storage, id)),
        });
      }
      return rows;
    }, context);
    let changed = false;
    for (const row of updates) {
      if (isDeepStrictEqual(this.#listed.get(row.id), row)) continue;
      this.#listed.set(row.id, row);
      changed = true;
    }
    if (!changed) return;
    this.#summaries = forest(this.#listed.values());
    for (const listener of this.#listeners) listener(this.#summaries);
  }

  /** Serve the HTTP surface, announce the bound port, and resume scheduling. */
  listen(): void {
    this.#server = serve(
      { fetch: this.#app.fetch, port: this.#options.port, hostname: this.#options.hostname },
      ({ port }) => process.stdout.write(`key host on http://${this.#options.hostname}:${port}\n`),
    );
    this.resume();
  }

  async close(): Promise<void> {
    this.#login?.abort();
    const closed = this.#server?.close() ?? Promise.resolve();
    this.#observation.detach();
    await this.#published;
    await this.#harness.close(context);
    await closed;
    rmSync(this.#tmp, { recursive: true, force: true });
  }
}

type ListedConversation = Pick<ConversationRecord, "id" | "owner"> & Omit<Summary, "depth">;

async function* conversations(tx: Tx, ids?: Iterable<ConversationId>) {
  if (ids === undefined) {
    yield* scan((cursor) => tx.scanConversations({}, SCAN_PAGE_SIZE, cursor));
    return;
  }
  for (const id of ids) {
    const conversation = await tx.conversation(id);
    if (conversation === undefined) throw new Error(`no conversation #${id}`);
    yield conversation;
  }
}

async function* scan<T>(page: (cursor?: Cursor) => Promise<Page<T, Cursor>>): AsyncGenerator<T> {
  let cursor: Cursor | undefined;
  do {
    const { items, next } = await page(cursor);
    yield* items;
    cursor = next;
  } while (cursor !== undefined);
}

/** A root's opening prompt line: the question it was started with. */
async function opening(tx: Tx, id: ConversationId): Promise<string> {
  for await (const entry of scan((cursor) =>
    tx.scanEntries({ conversationId: id, order: "ascending" }, 1, cursor),
  )) {
    if (AckEntry.is(entry)) continue;
    const message = entry.model?.[0];
    return message?.role === "user" ? contentText(message.content).split("\n", 1)[0].trim() : "";
  }
  return "";
}

async function appendAck(tx: Tx, id: ConversationId) {
  const { run } = await tx.doc(LiveDoc, id);
  await tx.appendEntry(AckEntry, id, { data: (run?.inputs.length ?? 0) > 0 });
}

const needsAck = (input: SubmissionRecord): boolean =>
  input.status === "done" || (input.status === "unanswered" && input.reason !== "aborted");

async function hasAttention(tx: Tx, storage: Storage, id: ConversationId) {
  const ack = await newestAck(tx, id);
  let atAck: SubmissionRecord | undefined;
  // Call after reading LiveDoc or scanning conversations on the commit line, so preceding
  // settlements are stored. A generation task can finish without finishing the run.
  for await (const input of scan((cursor) =>
    storage.scanSubmissions(
      { conversationId: id, order: "descending" },
      SCAN_PAGE_SIZE,
      cursor,
      context,
    ),
  )) {
    if (input.type !== "input" || input.entry === undefined) continue;
    if (ack === undefined || input.entry > ack.id) {
      if (needsAck(input)) return true;
    } else if (ack.data && (atAck?.entry === undefined || input.entry > atAck.entry)) {
      // The newest placed input at the marker was still pending when it was written.
      atAck = input;
    }
  }
  return atAck !== undefined && needsAck(atAck);
}

async function newestAck(tx: Tx, id: ConversationId) {
  for await (const entry of scan((cursor) =>
    tx.scanEntries({ conversationId: id, order: "descending" }, SCAN_PAGE_SIZE, cursor),
  )) {
    if (entry.conversationId !== id) break;
    if (AckEntry.is(entry)) return entry;
  }
}

/** The listed conversations in display order: one contiguous block per root — the tree rooted at an
 * ownerless conversation — the newest root first, so a root keeps its place as its children arrive,
 * and within a block a conversation ahead of its children, siblings ascending by id. */
function forest(conversations: Iterable<ListedConversation>): readonly Summary[] {
  const children = Map.groupBy(conversations, ({ owner }) => owner?.conversationId);
  const block = (
    { owner: _, ...summary }: ListedConversation,
    depth: number,
  ): readonly Summary[] => [
    { ...summary, depth },
    ...(children.get(summary.id) ?? [])
      .sort((left, right) => left.id - right.id)
      .flatMap((child) => block(child, depth + 1)),
  ];
  return (children.get(undefined) ?? [])
    .sort((left, right) => right.id - left.id)
    .flatMap((root) => block(root, 0));
}

/** A working directory's branch, when it is a repository: the footer shows it beside the path.
 * Ask with -C from here, so a retired worker's missing checkout is git's no-answer, not a spawn
 * failure. */
async function branchOf(cwd: string | undefined): Promise<string | undefined> {
  if (cwd === undefined) return undefined;
  return (
    (
      await answer(["-C", cwd, "symbolic-ref", "--quiet", "--short", "HEAD"], process.cwd())
    )?.trim() || undefined
  );
}
