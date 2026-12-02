// The host: one process owns the Session on SQLite and serves the transcripts over HTTP+SSE.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  type AuthType,
  clampThinkingLevel,
  contentText,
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
import { targetCwd } from "./cwd.ts";
import type { Target } from "./defaults.ts";
import { contextTokens as activeContextTokens, type Stats } from "./footer.ts";
import { answer, git } from "./git.ts";
import { LoginSession, type ProviderInfo } from "./login.ts";
import {
  assertInScope,
  assertRoleModel,
  assertScope,
  type ModelInfo,
  ModelScopeDoc,
  modelKey,
  modelName,
  nextInScope,
  type Role,
  type RoleModel,
  type RoleModels,
  RoleModelsDoc,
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

/** The available catalog and the ref keys a role or conversation may name. */
type Catalog = {
  readonly models: readonly ModelInfo[];
  readonly refs: ReadonlySet<string>;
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
    extensions: [CodingTools, keySystem(git), Agents],
    port: port(),
    hostname: bind(),
  };
}

/** One line in the transcript picker: a conversation, what the row calls it, and where it runs. */
export type Summary = {
  readonly id: number;
  /** What the row calls it: a root's and a researcher's first prompt line, a worker's name. */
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

  /** The available catalog and each role's stored models, exactly as configured. */
  async modelSettings(): Promise<{
    readonly roles: RoleModels;
    readonly models: readonly ModelInfo[];
  }> {
    const [catalog, roles] = await Promise.all([this.#catalog(), this.#stored(RoleModelsDoc)]);
    return { roles, models: catalog.models };
  }

  /** The levels new conversations and their children run at: `/thinking`'s choices, else the
   * default. */
  async thinkingDefaults(): Promise<Required<ThinkingDefaults>> {
    const defaults = await this.#stored(ThinkingDefaultsDoc);
    return {
      conversation: defaults.conversation ?? DEFAULT_THINKING_LEVEL,
      child: defaults.child ?? DEFAULT_THINKING_LEVEL,
    };
  }

  /** Set one target's level; each conversation clamps it to what its model supports. */
  async setThinkingDefault(target: Target, level: ModelThinkingLevel): Promise<void> {
    await this.#harness.commit(async (tx) => {
      (await tx.doc(ThinkingDefaultsDoc))[target] = level;
    }, context);
  }

  /** Replace one role's models; every ref is catalog-known and the default is in its scope. */
  async setRoleModels(role: Role, selection: RoleModel): Promise<void> {
    assertScope(selection.scope);
    assertInScope(selection.scope, selection.default);
    for (const ref of selection.scope) this.#model(ref);
    await this.#harness.commit(async (tx) => {
      (await tx.doc(RoleModelsDoc))[role] = {
        scope: selection.scope.map((ref) => ({ ...ref })),
        default: { ...selection.default },
      };
    }, context);
  }

  /** Point one role's default at a model its saved scope offers; both change in one commit. */
  async setRoleDefault(role: Role, ref: ModelRef): Promise<void> {
    this.#model(ref);
    await this.#harness.commit(async (tx) => {
      const roles = await tx.doc(RoleModelsDoc);
      const saved = assertRoleModel(role, roles);
      assertInScope(saved.scope, ref);
      roles[role] = {
        scope: saved.scope.map((member) => ({ ...member })),
        default: { ...ref },
      };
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

  /** A conversation's role, current model, and scope, from its ownership and stored documents. */
  async conversationModels(
    id: number,
  ): Promise<{ role: Role; model: ModelRef; scope: readonly ModelRef[] }> {
    return this.#harness.commit(
      (tx) => this.#conversationModels(tx, id as ConversationId),
      context,
    );
  }

  /** Switch a conversation's model, restoring its role's thinking target for the chosen model. */
  async setConversationModel(
    id: number,
    ref: ModelRef,
    options: { readonly saveDefault?: boolean } = {},
  ): Promise<{ model: ModelRef; thinkingLevel: ModelThinkingLevel }> {
    const catalog = await this.#catalog();
    this.#requireAvailable(catalog, ref);
    return this.#harness.commit(async (tx) => {
      const conversationId = id as ConversationId;
      const current = await this.#conversationModels(tx, conversationId);
      assertInScope(current.scope, ref);
      const roles = options.saveDefault === true ? await tx.doc(RoleModelsDoc) : undefined;
      const saved = roles === undefined ? undefined : assertRoleModel(current.role, roles);
      if (saved !== undefined) assertInScope(saved.scope, ref);
      const thinkingLevel = clampThinkingLevel(
        this.#model(ref),
        await this.#thinkingFor(tx, current.role),
      );
      await configure(tx, conversationId, { model: { ...ref }, thinkingLevel });
      if (roles !== undefined && saved !== undefined) {
        roles[current.role] = {
          scope: saved.scope.map((member) => ({ ...member })),
          default: { ...ref },
        };
      }
      return { model: { ...ref }, thinkingLevel };
    }, context);
  }

  /** Step a conversation to the next or previous model in its stored scope. */
  async cycleConversationModel(
    id: number,
    direction: "forward" | "backward",
  ): Promise<{ model: ModelRef; thinkingLevel: ModelThinkingLevel }> {
    return this.#harness.commit(async (tx) => {
      const conversationId = id as ConversationId;
      const current = await this.#conversationModels(tx, conversationId);
      const next = nextInScope(current.scope, current.model, direction);
      const thinkingLevel = clampThinkingLevel(
        this.#model(next),
        await this.#thinkingFor(tx, current.role),
      );
      await configure(tx, conversationId, { model: { ...next }, thinkingLevel });
      return { model: { ...next }, thinkingLevel };
    }, context);
  }

  /** Replace a conversation's scope; every ref is catalog-known and its current model stays in it. */
  async setConversationScope(id: number, scope: readonly ModelRef[]): Promise<readonly ModelRef[]> {
    assertScope(scope);
    for (const ref of scope) this.#model(ref);
    return this.#harness.commit(async (tx) => {
      const conversationId = id as ConversationId;
      const conversation = await tx.conversation(conversationId);
      if (conversation === undefined) throw new Error(`no conversation #${id}`);
      const agent = await tx.doc(AgentDoc, conversationId);
      if (agent.model === undefined) throw new Error(`conversation #${id} has no model`);
      assertInScope(scope, agent.model);
      const stored = scope.map((ref) => ({ ...ref }));
      (await tx.doc(ModelScopeDoc, conversationId)).scope = stored;
      return stored;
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
  #model(ref: { readonly provider: string; readonly modelId: string }) {
    const model = this.#options.models.getModel(ref.provider, ref.modelId);
    if (model === undefined) throw new Error(`unknown model: ${ref.provider}/${ref.modelId}`);
    return model;
  }

  /** The models of authenticated providers, with the keys a stored ref must match. */
  async #catalog(): Promise<Catalog> {
    const models = await this.#options.models.getAvailable();
    return {
      models: models.map(({ provider, id, name, contextWindow }) => ({
        provider,
        id,
        name,
        contextWindow,
      })),
      refs: new Set(models.map(({ provider, id }) => modelKey({ provider, modelId: id }))),
    };
  }

  /** A ref from the available catalog, or the failure that says why it cannot be selected now. */
  #requireAvailable(catalog: Catalog, ref: ModelRef): void {
    if (catalog.refs.has(modelKey(ref))) return;
    this.#model(ref);
    throw new Error(`model ${modelName(ref)} is not available`);
  }

  /** The level a role's conversations start at: the root's own target, or the child target. */
  async #thinkingFor(tx: Tx, role: Role): Promise<ModelThinkingLevel> {
    const defaults = await tx.doc(ThinkingDefaultsDoc);
    return defaults[role === "root" ? "conversation" : "child"] ?? DEFAULT_THINKING_LEVEL;
  }

  /** A conversation's stored role, current model, and scope, with its invariants checked. */
  async #conversationModels(
    tx: Tx,
    id: ConversationId,
  ): Promise<{ role: Role; model: ModelRef; scope: readonly ModelRef[] }> {
    const role = await this.#roleOf(tx, id);
    const agent = await tx.doc(AgentDoc, id);
    if (agent.model === undefined) throw new Error(`conversation #${id} has no model`);
    const scope = (await tx.doc(ModelScopeDoc, id)).scope;
    assertScope(scope);
    assertInScope(scope, agent.model);
    return {
      role,
      model: { ...agent.model },
      scope: scope.map((ref) => ({ ...ref })),
    };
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
    return new CombinedAutocompleteProvider([], cwd).getSuggestions([text], 0, text.length, {
      signal,
      force,
    });
  }

  /** Resolve a directory the client names against the host's filesystem. */
  resolveCwd(path: string, cwd: string | undefined): string {
    return targetCwd(path, cwd);
  }

  /** Start a root conversation in a directory the client has already resolved. */
  async run(
    cwd: string,
    prompt: string,
    choice?: { readonly model?: ModelRef; readonly scope?: readonly ModelRef[] },
  ): Promise<number> {
    cwd = targetCwd(cwd, undefined);
    const catalog = await this.#catalog();
    const id = await this.#harness.commit(async (tx) => {
      const roles = await tx.doc(RoleModelsDoc);
      const configured = assertRoleModel("root", roles);
      const scope = choice?.scope ?? configured.scope;
      assertScope(scope);
      if (choice?.scope !== undefined) for (const ref of scope) this.#model(ref);
      const model = choice?.model ?? configured.default;
      assertInScope(scope, model);
      this.#requireAvailable(catalog, model);
      const thinkingLevel = clampThinkingLevel(
        this.#model(model),
        await this.#thinkingFor(tx, "root"),
      );
      const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
      await configure(tx, created.id, {
        model: { ...model },
        cwd,
        thinkingLevel,
        instructions: AGENT_INSTRUCTIONS,
      });
      (await tx.doc(ModelScopeDoc, created.id)).scope = scope.map((ref) => ({ ...ref }));
      return created.id;
    }, context);
    const conversation = await this.#conversation(id);
    await conversation.submit({ type: "input", content: prompt, whenBusy: "steer" }, context);
    return id;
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
                const scope = (await tx.doc(ModelScopeDoc, id)).scope;
                (await tx.doc(ModelScopeDoc, created)).scope = scope.map((ref) => ({ ...ref }));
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
      // Roots are ownerless; a child lists only when its owner is one of the two delegate tools.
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
          ...(delegation.kind === "worker" ? { title: delegation.name } : {}),
        });
      }
      // Read each opening prompt and per-conversation document in the same commit, so every agent
      // has the same title source and the list is one consistent picture. Drafts live only inside
      // the commit, and the list needs just two scalars of the live one.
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
  /** What the row calls it: a worker's name, or the opening prompt's first line. */
  readonly title: string;
  readonly cwd: string | undefined;
  readonly streaming: boolean;
  /** Why the conversation's newest run ended without an answer; absent when it answered. */
  readonly failure: RunFailureReason | undefined;
};

/** A root's or a researcher's opening prompt line: the question it was started with. */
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
