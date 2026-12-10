// The host: one process owns the Session on SQLite and serves the transcripts over HTTP+SSE.
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  type ConversationId,
  type ConversationRecord,
  type ConversationView,
  type Cursor,
  configure,
  createRegistry,
  defineDoc,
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
  type RunFailureReason,
  type SessionDocToken,
  type Storage,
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
  modelDefault,
  modelKey,
  modelName,
  modelTarget,
  nextInScope,
  type Role,
  type ScopeEdit,
} from "./models.ts";
import { loadSandboxManifest, type SandboxManifest, sandboxEnv } from "./sandbox.ts";
import { AGENT_INSTRUCTIONS, delegationOf, keySystem, RESEARCHER_INSTRUCTIONS } from "./system.ts";
import { DEFAULT_THINKING_LEVEL, type ThinkingDefaults, ThinkingDefaultsDoc } from "./thinking.ts";

/** The host's key, its git bound to the real one. */

const context = BACKGROUND_CONTEXT;
const SCAN_PAGE_SIZE = 256;

/** The conversations whose current stop has been looked at: its transcript was opened, or already
 * open when the stop landed. A mark belongs to the stop it silenced: the root moving on retires
 * it, so the next stop flags. */
const SeenDoc = defineDoc<{ seen: number[] }>({
  kind: "key.seen",
  version: 1,
  scope: "session",
  initial: () => ({ seen: [] }),
  // Changed rarely and tiny: store each change as a base, never a long delta chain.
  checkpointWhen: () => true,
});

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
    extensions: [CodingTools, keySystem(git, models), Agents],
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
  /** The root stopped here, the next move is the human's, and no one has looked since. */
  readonly attention: boolean;
};

export class Host {
  #harness!: Harness;
  #summaries: readonly Summary[] = [];
  #server!: ServerType;
  readonly #app = api(this);
  #listeners = new Set<(summaries: readonly Summary[]) => void>();
  /** Conversations a client currently has open, by id: a stop that lands under a watch is seen. */
  #watchers = new Map<number, number>();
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

  /** One conversation's live view, when the conversation exists. Attaching one is a human
   * looking: the conversation's stop counts as seen, its mark retired. Stays counted while the
   * view is open, so a stop that lands meanwhile is seen too. */
  async watch(id: number) {
    const conversation = await this.#harness.conversation(id as ConversationId, context);
    if (conversation === undefined) return undefined;
    this.#watchers.set(id, (this.#watchers.get(id) ?? 0) + 1);
    const watch = await conversation.watch(context);
    await this.#publish();
    void watch.closed.then(() => {
      const remaining = this.#watchers.get(id);
      if (remaining === undefined)
        throw new Error(`conversation #${id} was not counted as watched`);
      if (remaining === 1) this.#watchers.delete(id);
      else this.#watchers.set(id, remaining - 1);
    });
    return watch;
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

  /** The next request's context size, from its active messages rather than the rendered window. */
  async contextTokens(id: number): Promise<number> {
    const conversation = await this.#conversation(id as ConversationId);
    return activeContextTokens(await conversation.context(context));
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
    for (const ref of edit.add) this.#requireAvailable(available, ref);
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
    this.#requireAvailable(catalog, ref);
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
    this.#requireAvailable(await this.#catalog(), ref);
    const conversationId = id as ConversationId;
    return this.#harness.commit(async (tx) => {
      const role = await this.#roleOf(tx, conversationId);
      const configuration = await this.#modelConfiguration(tx, ref, role);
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
      const configuration = await this.#modelConfiguration(tx, next, role);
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
      this.#requireThinkingLevel(model, level);
      await configure(tx, conversationId, { thinkingLevel: level });
    }, context);
  }

  /** What a view cannot say: the branch and the context window. */
  async stats(view: ConversationView): Promise<Stats> {
    const agent = view.docs["pi.agent"] as AgentState | undefined;
    if (agent?.model === undefined)
      throw new Error(`conversation ${view.conversation.id} has no model`);
    const model = this.#model(agent.model);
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

    // The task graph is the host's change feed: every run, tool call, and owned conversation
    // advances it, so the list is recomputed whenever any of them moves.
    const watch = await this.#harness.watchTaskGraph(context);
    watch.start(async (call) => {
      if (call.kind === "value") await this.#publish();
    });
    await this.#publish();
  }

  /** One conversation, or the loud failure of an id that names none. */
  async #conversation(id: ConversationId) {
    const conversation = await this.#harness.conversation(id, context);
    if (conversation === undefined) throw new Error(`no conversation #${id}`);
    return conversation;
  }

  /** One catalog model, or the loud failure of a default that names none. */
  #model(ref: ModelRef) {
    const model = this.#options.models.getModel(ref.provider, ref.modelId);
    if (model === undefined) throw new Error(`unknown model: ${ref.provider}/${ref.modelId}`);
    return model;
  }

  /** The keys of authenticated models a stored ref may name. */
  async #catalog(): Promise<ReadonlySet<string>> {
    return availableModelKeys(await this.#options.models.getAvailable());
  }

  /** A ref from the available catalog, or the failure that says why it cannot be selected now. */
  #requireAvailable(catalog: ReadonlySet<string>, ref: ModelRef): void {
    if (catalog.has(modelKey(ref))) return;
    this.#model(ref);
    throw new Error(`model ${modelName(ref)} is not available`);
  }

  #requireThinkingLevel(model: ModelRef, level: ModelThinkingLevel): void {
    if (!getSupportedThinkingLevels(this.#model(model)).includes(level))
      throw new Error(`${modelName(model)} does not support thinking level ${level}`);
  }

  /** A requested level must be supported. Only role defaults are clamped. */
  async #modelConfiguration(
    tx: Tx,
    model: ModelRef,
    role: Role,
    thinkingLevel?: ModelThinkingLevel,
  ): Promise<ModelConfiguration> {
    if (thinkingLevel !== undefined) {
      this.#requireThinkingLevel(model, thinkingLevel);
      return { model: { ...model }, thinkingLevel };
    }
    const level = (await tx.doc(ThinkingDefaultsDoc))[role] ?? DEFAULT_THINKING_LEVEL;
    return { model: { ...model }, thinkingLevel: clampThinkingLevel(this.#model(model), level) };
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

  /** Commit the initial agent before admitting its first prompt. */
  async createConversation(input: {
    readonly cwd: string;
    readonly prompt: string;
    readonly model?: ModelRef;
    readonly thinkingLevel?: ModelThinkingLevel;
  }): Promise<{ conversation: ConversationId } & ModelConfiguration> {
    const { model: requested, thinkingLevel, prompt } = input;
    if (thinkingLevel !== undefined && requested === undefined)
      throw new Error("thinkingLevel requires a model");
    const cwd = hostPath(input.cwd);
    if (!statSync(cwd).isDirectory()) throw new Error(`not a directory: ${cwd}`);
    const catalog = await this.#catalog();
    if (requested !== undefined) this.#requireAvailable(catalog, requested);
    const created = await this.#harness.commit(async (tx) => {
      const model =
        requested ??
        modelDefault("root", effectiveSelection((await tx.doc(ModelPreferencesDoc)).root, catalog));
      const configuration = await this.#modelConfiguration(tx, model, "root", thinkingLevel);
      const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });
      await configure(tx, id, { ...configuration, cwd, instructions: AGENT_INSTRUCTIONS });
      return { conversation: id, ...configuration };
    }, context);
    const conversation = await this.#conversation(created.conversation);
    await conversation.submit({ type: "input", content: prompt }, context);
    return created;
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
    await this.#publish();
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

  /** Message a conversation directly, steering its current run when it is busy. */
  async continue(conversationId: number, prompt: string): Promise<void> {
    const conversation = await this.#conversation(conversationId as ConversationId);
    await conversation.submit({ type: "input", content: prompt, whenBusy: "steer" }, context);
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

  /** Interrupt current work, including the foreground children its tool calls own. */
  async interrupt(conversationId: number): Promise<void> {
    const conversation = await this.#conversation(conversationId as ConversationId);
    await conversation.abort(context);
  }

  /** Recompute the transcript list as one commit that also settles the seen marks it says are
   * due, then push it to every attached client. */
  async #publish(): Promise<void> {
    const summaries = await this.#harness.commit(async (tx) => {
      const all = async <T>(
        scan: (cursor: Cursor | undefined) => Promise<Page<T, Cursor>>,
      ): Promise<readonly T[]> => {
        const items: T[] = [];
        let cursor: Cursor | undefined;
        for (;;) {
          const page = await scan(cursor);
          items.push(...page.items);
          if (page.next === undefined) return items;
          cursor = page.next;
        }
      };
      // Roots are ownerless; a child lists only when its owner is a delegation.
      // Other task-owned conversations stay durable but never list.
      const conversations = await all((cursor) => tx.scanConversations({}, SCAN_PAGE_SIZE, cursor));
      const listed: (ContextConversation & { readonly role: Role; readonly title?: string })[] = [];
      for (const { id, owner } of conversations) {
        if (owner === undefined) {
          listed.push({ id, owner, role: "root" });
          continue;
        }
        const delegation = await delegationOf(tx, owner.taskId);
        if (delegation === undefined) continue;
        listed.push({
          id,
          owner,
          role: delegation.kind,
          title: delegation.description,
        });
      }
      // Read root opening prompts and per-conversation documents in the same commit, so the list
      // is one consistent picture. Drafts live only inside the commit.
      const detail: ListedConversation[] = [];
      for (const { id, owner, role, title } of listed) {
        const live = await tx.doc(LiveDoc, id as ConversationId);
        detail.push({
          id,
          owner,
          role,
          title: title ?? (await opening(tx, id as ConversationId)),
          cwd: (await tx.doc(AgentDoc, id as ConversationId)).cwd,
          streaming: live.run !== undefined,
          failure: live.runFailure?.reason,
        });
      }
      // The settled marks are the doc: retire the stops that ended — the root moved on, so the
      // next stop flags anew — and stand the ones a looker just witnessed.
      const seenDoc = await tx.doc(SeenDoc);
      const seen = new Set(seenDoc.seen);
      let changed = false;
      const summaries = forest(detail).map(
        ({ id, depth, role, title, cwd, streaming, failure }) => {
          const stoppedHere = role === "root" && !streaming && failure !== "aborted";
          if (stoppedHere && this.#watchers.has(id) && !seen.has(id)) {
            seen.add(id);
            changed = true;
          } else if (!stoppedHere && role === "root" && seen.delete(id)) changed = true;
          return {
            id,
            title,
            role,
            cwd,
            depth,
            streaming,
            attention: stoppedHere && !seen.has(id),
          };
        },
      );
      if (changed) seenDoc.seen = [...seen];
      return summaries;
    }, context);
    this.#summaries = summaries;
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
    await this.#harness.close(context);
    await closed;
    rmSync(this.#tmp, { recursive: true, force: true });
  }
}

/** A conversation the list shows, with the task edge that names and places it. */
type ContextConversation = Pick<ConversationRecord, "id" | "owner">;

/** The same conversation with what its run, its opening prompt, and its documents say. */
type ListedConversation = ContextConversation & {
  readonly role: Role;
  /** A root's first prompt line, or a delegation's description. */
  readonly title: string;
  readonly cwd: string | undefined;
  readonly streaming: boolean;
  /** Why the conversation's newest run ended without an answer; absent when it answered. */
  readonly failure: RunFailureReason | undefined;
};

/** A root's opening prompt line: the question it was started with. */
async function opening(tx: Tx, id: ConversationId): Promise<string> {
  const first = (await tx.scanEntries({ conversationId: id, order: "ascending" }, 1)).items[0];
  const message = first?.model?.[0];
  return message?.role === "user" ? contentText(message.content).split("\n", 1)[0].trim() : "";
}

/** The listed conversations in display order: one contiguous block per root — the tree rooted at an
 * ownerless conversation — the newest root first, so a root keeps its place as its children arrive,
 * and within a block a conversation ahead of its children, siblings ascending by id. */
function forest<T extends ContextConversation>(
  conversations: readonly T[],
): readonly (T & { readonly depth: number })[] {
  const block = (root: T, depth: number): readonly (T & { readonly depth: number })[] => [
    { ...root, depth },
    ...conversations
      .filter(({ owner }) => owner?.conversationId === root.id)
      .sort((left, right) => left.id - right.id)
      .flatMap((child) => block(child, depth + 1)),
  ];
  return conversations
    .filter(({ owner }) => owner === undefined)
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
