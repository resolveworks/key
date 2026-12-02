// A dumb terminal chat: all state lives in the host; the client keeps which view is open —
// and every view's own draft — and renders the whole screen from that state on change.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AuthType } from "@earendil-works/pi-ai";
import {
  ConversationTranscript,
  type ConversationView,
  type Cursor,
  type EntryRecord,
  type ModelRef,
  type Page,
  type TranscriptView,
} from "@earendil-works/pi-durable";
import {
  type Component,
  Container,
  Editor,
  isKeyRelease,
  type KeybindingsConfig,
  KeybindingsManager,
  matchesKey,
  ProcessTerminal,
  type SelectItem,
  SelectList,
  Spacer,
  setKeybindings,
  Text,
  type TUI,
  TUI_KEYBINDINGS,
  TuiMainScreen,
} from "@earendil-works/pi-tui";
import { type ClientResponse, hc } from "hono/client";
import type { ResponseFormat } from "hono/types";
import { EventSource } from "undici";
import type { api } from "./api.ts";
import type { Target } from "./defaults.ts";
import type { FilterList } from "./filter-list.ts";
import { dot, Footer, type Stats } from "./footer.ts";
import type { Summary } from "./host.ts";
import type { LoginEvent, ProviderInfo } from "./login.ts";
import { LoginPicker, LoginView } from "./login-ui.ts";
import { ModelPicker } from "./model-picker.ts";
import {
  assertInScope,
  assertRoleModel,
  assertScope,
  type ModelInfo,
  modelKey,
  modelName,
  nextInScope,
  ROLES,
  type Role,
  type RoleModels,
  roleLabel,
} from "./models.ts";
import { provider } from "./prompt.ts";
import {
  ScopePicker,
  type ScopeSelection,
  type ScopeTarget,
  type ScopeTargetId,
} from "./scope-picker.ts";
import { LAYOUT, selectTheme, style } from "./theme.ts";
import { ThinkingPicker } from "./thinking-picker.ts";
import { transcript } from "./trajectory.ts";
import { forkable, forkPoint, treePicker } from "./tree.ts";

const RECONNECT_MS = 250;
/** Where a client restart picks up: the transcript that was open, if any. */
const cursorFile = (): string => join(process.cwd(), ".key", "client.json");

/** This client's opinions over pi-tui's editing grammar: [] claims a key outright, so the
 * input listener below can own ctrl+c and ctrl+y. */
export const keybinds: KeybindingsConfig = {
  "tui.input.copy": [],
  "tui.editor.yank": [],
  "tui.select.cancel": ["escape"],
};

/** A fresh trajectory runs where `/new` named it — by default where the conversation before it ran —
 * with the model and scope its next run may choose, until `/new` resets them. */
type Fresh = {
  readonly kind: "new";
  readonly cwd?: string;
  readonly model?: ModelRef;
  readonly scope?: readonly ModelRef[];
};

type View = Fresh | { readonly kind: "transcript"; readonly id: number };

/** The available catalog and each role's stored models, as `/model` reads them. */
type ModelSettings = {
  readonly roles: RoleModels;
  readonly models: readonly ModelInfo[];
};

/** The choice the current view opens on in the scope picker. */
type CurrentChoice = {
  readonly label: string;
  readonly scope: readonly ModelRef[];
  readonly model: ModelRef;
};

/** The picker that issued an async choice, so a late answer cannot close or overwrite its successor. */
type PickerTicket = { current: boolean };

/** What the screen shows: one view, or an overlay covering the view it left — escape
 * returns there, draft intact. */
type Mode =
  | { readonly kind: "view"; readonly view: View }
  | { readonly kind: "list"; readonly back: View; selected: number | undefined }
  | { readonly kind: "overlay"; readonly back: View; readonly picker: Overlay };

type Overlay =
  | ModelPicker
  | ScopePicker
  | ThinkingPicker
  | LoginPicker
  | LoginView
  | FilterList<EntryRecord>;

/** A view's key in the drafts, and its place in the ring. */
type Name = "new" | number;

const nameOf = (view: View): Name => (view.kind === "new" ? "new" : view.id);

/** What a running client hands its owner: one way to leave without the terminal's exit. */
export type ClientSession = { close(): void };

export async function open(
  base: string,
  tui: TUI = new TuiMainScreen(new ProcessTerminal()),
): Promise<ClientSession> {
  setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS, keybinds));
  const client = hc<ReturnType<typeof api>>(base);

  // All client state; every change flows through `render`, which derives the whole screen from it.
  /** The composer: retargeted by `/new`; a place in the ring only while its draft has text. */
  let composer: Fresh = { kind: "new" };
  /** `/new` starts a new pending choice; a change of this epoch invalidates queued model steps. */
  let composerEpoch = 0;
  let mode: Mode = { kind: "view", view: composer };
  /** Every view's unsent text; a swap exchanges them, so a draft never follows its typist. */
  const drafts = new Map<Name, string>();
  let summaries: readonly Summary[] = [];
  let view: TranscriptView | undefined;
  let history: ConversationTranscript | undefined;
  let incoming: Promise<void> = Promise.resolve();
  let stats: Stats | undefined;
  let contextTokens = 0;
  /** A failed action, shown once until the next state replaces it. */
  let notice: string | undefined;
  let starting = false;
  let loginWatch: (() => void) | undefined;

  const fail = (error: unknown): void => {
    notice = String(error);
    render();
  };

  const streaming = (id: number): boolean =>
    summaries.some((summary) => summary.id === id && summary.streaming);

  /** The view the editor holds the draft of — on screen, or covered by the list. */
  const place = (): View => (mode.kind === "view" ? mode.view : mode.back);

  const openConversation = (): number | undefined =>
    mode.kind === "view" && mode.view.kind === "transcript" ? mode.view.id : undefined;

  /** `/new` stays in the root project's directory, even when opened from a worker's checkout. */
  const leaving = (): string | undefined => {
    const here = place();
    return here.kind === "transcript" ? inheritCwd(summaries, here.id) : here.cwd;
  };

  // The terminal owns the screen and the scrollback: within a view the document only grows, so
  // rendered lines scroll up into history instead of being redrawn. A selector replaces the
  // document and clears the dock and the footer, so the list owns a clean screen.
  const document = new Container();
  const dock = new Container();
  const prompt = new Editor(tui, { borderColor: style.borderMuted, selectList: selectTheme });
  // Completions run on the host's filesystem, not this one; a superseded request is aborted, and
  // the editor wants no answer rather than a crash.
  const complete = async (text: string, force: boolean, signal: AbortSignal) => {
    const cwd = leaving();
    if (cwd === undefined) return null;
    try {
      const response = await call(() =>
        client.api.complete.$post({ json: { cwd, text, force } }, { init: { signal } }),
      );
      return await response.json();
    } catch (error) {
      if (signal.aborted) return null;
      throw error;
    }
  };
  prompt.setAutocompleteProvider(provider(complete, leaving));
  /** The composer's draft, wherever it lives: the editor's text while open, its store while covered. */
  const composerDraft = (): string =>
    place().kind === "new" ? prompt.getText() : (drafts.get("new") ?? "");
  const footer = new Footer();
  tui.addChild(document);
  tui.addChild(dock);
  tui.addChild(footer);

  let watching: { readonly stop: () => void } | undefined;
  let watchedId: number | undefined;

  const show = (components: readonly Component[]): void => {
    document.clear();
    for (const component of components) document.addChild(component);
  };

  const showPrompt = (): void => {
    dock.clear();
    dock.addChild(prompt);
    tui.setFocus(prompt);
  };

  const hidePrompt = (): void => dock.clear();

  const syncWatch = (): void => {
    const id = openConversation();
    if (id === watchedId) return;
    watching?.stop();
    watching = undefined;
    watchedId = id;
    view = undefined;
    history = undefined;
    incoming = Promise.resolve();
    stats = undefined;
    contextTokens = 0;
    if (id === undefined) return;
    const current = new ConversationTranscript(async (query, limit) => {
      const response = await call(() =>
        client.api.conversations[":id"].entries.$get({
          param: { id: String(id) },
          query: {
            limit: String(limit),
            ...(query.minEntryId === undefined ? {} : { minEntryId: query.minEntryId }),
            ...(query.maxEntryId === undefined ? {} : { maxEntryId: query.maxEntryId }),
            ...(query.order === undefined ? {} : { order: query.order }),
          },
        }),
      );
      // Hono's `JSONParsed` flattens the page's recursive `JsonValue` and its discriminated message
      // union, so what it infers is not the host's `Page`: this one answer the client names itself.
      return (await response.json()) as Page<EntryRecord, Cursor>;
    });
    history = current;
    const url = client.api.conversations[":id"].$url({ param: { id: String(id) } });
    watching = {
      stop: follow<Frame>(url, (frame) => {
        incoming = incoming
          .then(async () => {
            if (history !== current) return;
            view = current.merge(frame.view);
            stats = frame.stats ?? stats;
            contextTokens = frame.contextTokens;
            notice = undefined;
            render();
            const loaded = await loadMissing(current, view);
            if (history !== current) return;
            view = loaded;
            render();
          })
          .catch(fail);
      }),
    };
  };

  /** View = f(state). */
  const render = (): void => {
    syncWatch();
    if (mode.kind === "list") {
      const page = mode;
      hidePrompt();
      const list = new SelectList(
        rows(summaries),
        Math.max(1, tui.terminal.rows - 2),
        selectTheme,
        LAYOUT,
      );
      const index = summaries.findIndex((summary) => summary.id === page.selected);
      if (index >= 0) list.setSelectedIndex(index);
      list.onSelectionChange = (item) => {
        if (mode.kind === "list") mode.selected = Number(item.value);
      };
      list.onSelect = (item) => swap({ kind: "transcript", id: Number(item.value) });
      list.onCancel = () => swap(page.back);
      show([new Spacer(1), list]);
      tui.setFocus(list);
      footer.show(undefined);
    } else if (mode.kind === "overlay") {
      hidePrompt();
      show([mode.picker]);
      tui.setFocus(mode.picker);
      footer.show(undefined);
    } else if (mode.view.kind === "new") {
      showPrompt();
      const instruction =
        mode.view.cwd === undefined
          ? "new trajectory · choose a directory with /new <path>"
          : "new trajectory · type to start";
      show([new Text(style.dim(instruction), 0, 0)]);
      footer.show(mode.view.cwd, mode.view.model);
    } else {
      const id = mode.view.id;
      showPrompt();
      if (view === undefined) {
        show([new Text(style.dim("connecting…"), 0, 0)]);
        const summary = summaries.find((candidate) => candidate.id === id);
        footer.show(summary?.cwd);
      } else {
        show(transcript(view));
        if (stats !== undefined) footer.watch(view, stats, contextTokens);
      }
    }
    if (notice !== undefined) document.addChild(new Text(style.error(notice), 0, 0));
    tui.requestRender();
  };

  /** The one way the open view ever changes: the leaving view keeps its draft, the entering one
   * lends its own, and the cursor records where a restart picks up. */
  const swap = (next: View): void => {
    loginWatch?.();
    loginWatch = undefined;
    drafts.set(nameOf(place()), prompt.getText());
    prompt.setText(drafts.get(nameOf(next)) ?? "");
    saveCursor(next.kind === "transcript" ? next.id : undefined);
    mode = { kind: "view", view: next };
    notice = undefined;
    render();
  };

  /** Cover the screen with the list, opening on the conversation beneath it. */
  const showList = (): void => {
    const here = place();
    mode = { kind: "list", back: here, selected: here.kind === "transcript" ? here.id : undefined };
    notice = undefined;
    render();
  };

  /** Cover the screen with a picker: fetch what it needs and open it, or turn the failure into
   * the notice. */
  const overlay = async (back: View, open: () => Promise<Overlay>): Promise<void> => {
    try {
      const picker = await open();
      mode = { kind: "overlay", back, picker };
      notice = undefined;
      render();
    } catch (error) {
      fail(error);
    }
  };

  /** The catalog and the stored roles, read fresh whenever a model choice needs them. */
  const readSettings = async (): Promise<ModelSettings> => {
    const response = await call(() => client.api.models.$get());
    return await response.json();
  };

  /** Resolve the scope's refs to catalog entries in the order it gives them. A ref the available
   * catalog does not know is a failure, never a row to hide. */
  const scopedModels = (settings: ModelSettings, scope: readonly ModelRef[]): ModelInfo[] =>
    scope.map((ref) => {
      const found = settings.models.find(
        (model) => modelKey({ provider: model.provider, modelId: model.id }) === modelKey(ref),
      );
      if (found === undefined) throw new Error(`model ${modelName(ref)} is not available`);
      return found;
    });

  /** A fresh trajectory's next run before resolving its scope against the catalog: its pending
   * choices, else the root role's seed. */
  const freshSelection = (
    view: Fresh,
    settings: ModelSettings,
  ): {
    readonly scope: readonly ModelRef[];
    readonly model: ModelRef;
    readonly default: ModelRef;
  } => {
    const configured = assertRoleModel("root", settings.roles);
    return {
      scope: view.scope ?? configured.scope,
      model: view.model ?? configured.default,
      default: configured.default,
    };
  };

  /** A fresh trajectory's next run, with its scope resolved to the available catalog. */
  const freshModels = (
    view: Fresh,
    settings: ModelSettings,
  ): {
    readonly models: ModelInfo[];
    readonly scope: readonly ModelRef[];
    readonly model: ModelRef;
    readonly default: ModelRef;
  } => {
    const selection = freshSelection(view, settings);
    return { ...selection, models: scopedModels(settings, selection.scope) };
  };

  /** Change the composer without moving the screen: the view that shows it keeps showing it. */
  const updateComposer = (next: Fresh): void => {
    const previous = composer;
    composer = next;
    if (mode.kind === "view" && mode.view === previous) mode = { ...mode, view: next };
    else if (mode.kind === "overlay" && mode.back === previous) mode = { ...mode, back: next };
    else if (mode.kind === "list" && mode.back === previous) mode = { ...mode, back: next };
  };

  /** Close an overlay onto the view it covered; the composer may have resolved its cwd meanwhile. */
  const closeTo = (back: View): View => (back.kind === "new" ? composer : back);

  const chooseConversation = async (
    back: View & { readonly kind: "transcript" },
    ticket: PickerTicket,
    chosen: ModelInfo,
    saveDefault: boolean,
  ): Promise<void> => {
    try {
      await call(() =>
        client.api.conversations[":id"].model.$post({
          param: { id: String(back.id) },
          json: { provider: chosen.provider, modelId: chosen.id, saveDefault },
        }),
      );
      if (!ticket.current) return;
      ticket.current = false;
      swap(back);
    } catch (error) {
      if (ticket.current) fail(error);
    }
  };

  const chooseFresh = async (
    ticket: PickerTicket,
    chosen: ModelInfo,
    saveDefault: boolean,
  ): Promise<void> => {
    const epoch = composerEpoch;
    const ref = { provider: chosen.provider, modelId: chosen.id };
    try {
      if (saveDefault)
        await call(() => client.api.models.roles.default.$post({ json: { role: "root", ...ref } }));
      if (!ticket.current || composerEpoch !== epoch) return;
      const next = { ...composer, model: ref };
      updateComposer(next);
      ticket.current = false;
      swap(next);
    } catch (error) {
      if (ticket.current && composerEpoch === epoch) fail(error);
    }
  };

  /** The scope's available models, current selection, and role default — for the open transcript,
   * or for the fresh composer's pending choice. Enter switches; Ctrl+S saves the role default too. */
  const showModels = async (back: View): Promise<void> => {
    const ticket: PickerTicket = { current: true };
    if (back.kind === "new") {
      await overlay(back, async () => {
        const settings = await readSettings();
        const effective = freshModels(back, settings);
        return new ModelPicker(tui, {
          models: effective.models,
          current: effective.model,
          role: "root",
          default: effective.default,
          onSelect: (chosen, saveDefault) => void chooseFresh(ticket, chosen, saveDefault),
          onCancel: () => {
            ticket.current = false;
            swap(closeTo(back));
          },
        });
      });
      return;
    }
    await overlay(back, async () => {
      const settings = await readSettings();
      const response = await call(() =>
        client.api.conversations[":id"].models.$get({ param: { id: String(back.id) } }),
      );
      const current = await response.json();
      return new ModelPicker(tui, {
        models: scopedModels(settings, current.scope),
        current: current.model,
        role: current.role,
        default: settings.roles[current.role]?.default,
        onSelect: (chosen, saveDefault) =>
          void chooseConversation(back, ticket, chosen, saveDefault),
        onCancel: () => {
          ticket.current = false;
          swap(back);
        },
      });
    });
  };

  /** The scope picker's tabs: the view's current choice when it has one, then each role exactly
   * as stored — an unconfigured role opens as an empty draft. */
  const scopeTargets = (
    settings: ModelSettings,
    current: CurrentChoice | undefined,
  ): ScopeTarget[] => [
    ...(current === undefined
      ? []
      : [
          {
            id: "current" as const,
            label: current.label,
            scope: current.scope,
            current: current.model,
          },
        ]),
    ...ROLES.map((role): ScopeTarget => {
      const configured = settings.roles[role];
      return {
        id: role,
        label: roleLabel(role),
        scope: configured?.scope ?? [],
        ...(configured?.default === undefined ? {} : { default: configured.default }),
      };
    }),
  ];

  /** The four-target editor. Saves stay staged per tab: an accepted save reflects into the draft,
   * a refused one leaves it editable, and a late answer lands only while its picker is still up. */
  const scopeEditor = (
    back: View,
    settings: ModelSettings,
    current: CurrentChoice | undefined,
    initial: ScopeTargetId,
  ): ScopePicker => {
    let live = settings;
    const epoch = composerEpoch;
    let picker: ScopePicker;
    const save = (target: ScopeTargetId, selection: ScopeSelection): void => {
      void (async () => {
        try {
          if (target === "current") {
            if (back.kind === "transcript") {
              const response = await call(() =>
                client.api.conversations[":id"].scope.$post({
                  param: { id: String(back.id) },
                  json: { scope: selection.scope.map((ref) => ({ ...ref })) },
                }),
              );
              const { scope } = await response.json();
              picker.setSaved("current", { scope });
            } else {
              if (composerEpoch !== epoch) return;
              const effective = freshSelection(composer, live);
              assertScope(selection.scope);
              assertInScope(selection.scope, effective.model);
              updateComposer({
                ...composer,
                scope: selection.scope.map((ref) => ({ ...ref })),
              });
              picker.setSaved("current", { scope: selection.scope });
            }
          } else {
            const role: Role = target;
            if (selection.default === undefined)
              throw new Error(`${roleLabel(role)} has no default: choose a default with Ctrl+D`);
            const chosen = {
              scope: selection.scope.map((ref) => ({ ...ref })),
              default: { ...selection.default },
            };
            await call(() => client.api.models.roles.$post({ json: { role, ...chosen } }));
            live = { ...live, roles: { ...live.roles, [role]: chosen } };
            picker.setSaved(role, chosen);
          }
          if (mode.kind === "overlay" && mode.picker === picker) {
            notice = undefined;
            render();
          }
        } catch (error) {
          if (mode.kind === "overlay" && mode.picker === picker) fail(error);
        }
      })();
    };
    picker = new ScopePicker(tui, live.models, scopeTargets(live, current), initial, save, () =>
      swap(closeTo(back)),
    );
    return picker;
  };

  /** `/scoped-models`: edit this conversation's or this pending trajectory's scope first; Tab also
   * reaches each role's saved settings. */
  const showScopedModels = async (back: View): Promise<void> => {
    await overlay(back, async () => {
      const settings = await readSettings();
      if (back.kind === "transcript") {
        const response = await call(() =>
          client.api.conversations[":id"].models.$get({ param: { id: String(back.id) } }),
        );
        const current = await response.json();
        return scopeEditor(
          back,
          settings,
          { label: "this conversation", scope: current.scope, model: current.model },
          "current",
        );
      }
      const effective = freshSelection(back, settings);
      return scopeEditor(
        back,
        settings,
        { label: "next conversation", scope: effective.scope, model: effective.model },
        "current",
      );
    });
  };

  /** `/model-defaults`: open the same editor on the transcript's role, or on main for a fresh
   * composer. An unconfigured role opens empty, ready to bootstrap from the catalog. */
  const showModelDefaults = async (back: View): Promise<void> => {
    await overlay(back, async () => {
      const settings = await readSettings();
      if (back.kind === "transcript") {
        const response = await call(() =>
          client.api.conversations[":id"].models.$get({ param: { id: String(back.id) } }),
        );
        const current = await response.json();
        return scopeEditor(
          back,
          settings,
          { label: "this conversation", scope: current.scope, model: current.model },
          current.role,
        );
      }
      const effective =
        settings.roles.root === undefined ? undefined : freshSelection(back, settings);
      return scopeEditor(
        back,
        settings,
        effective === undefined
          ? undefined
          : { label: "next conversation", scope: effective.scope, model: effective.model },
        "root",
      );
    });
  };

  /** The picker's enter sets the default its header names and stays open, so one `/thinking`
   * can set both; escape returns to `back`. */
  const showThinking = async (target: Target, back: View): Promise<void> => {
    await overlay(back, async () => {
      const response = await call(() => client.api.thinking.$get());
      const { defaults } = await response.json();
      const picker = new ThinkingPicker(
        tui,
        defaults,
        target,
        async (chosen, level) => {
          try {
            await call(() => client.api.thinking.$post({ json: { target: chosen, level } }));
            picker.setDefault(chosen, level);
          } catch (error) {
            fail(error);
          }
        },
        () => swap(back),
      );
      return picker;
    });
  };

  /** Fork from an entry in the open transcript. The picker owns the source's entries while it
   * is open; escape returns to the source, enter opens the independent fork. */
  const showTree = (back: View): void => {
    if (back.kind !== "transcript" || view === undefined) {
      notice = "open a transcript and wait for it to load before using /tree";
      render();
      return;
    }
    const entries = view.items.flatMap((item) => (item.kind === "entry" ? [item.entry] : []));
    if (entries.length === 0) {
      notice = "this transcript has no entries to fork from";
      render();
      return;
    }
    const source = back.id;
    const newest = forkable(entries).at(-1)?.id;
    const picker = treePicker(
      tui,
      entries,
      (entry) => {
        const point = forkPoint(entries, entry);
        // Inheriting the newest entry would duplicate the conversation; a user message cuts before
        // itself instead, so picking it is still the edit the picker is for.
        if (point.at === newest) {
          swap(back);
          notice = "already at the newest entry";
          render();
          return;
        }
        void fork(source, point.at, point.draft);
      },
      () => swap(back),
    );
    mode = { kind: "overlay", back, picker };
    notice = undefined;
    render();
  };

  const showLogin = async (back: View): Promise<void> =>
    overlay(back, async () => {
      const response = await call(() => client.api.providers.$get());
      const providers = await response.json();
      return new LoginPicker(
        tui,
        providers,
        (provider, type) => void startLogin(back, provider, type),
        () => swap(back),
      );
    });

  const startLogin = async (back: View, provider: ProviderInfo, type: AuthType): Promise<void> => {
    try {
      await call(() => client.api.login.$post({ json: { provider: provider.id, type } }));
      const view = new LoginView(
        tui,
        provider,
        type,
        (id, value) => void answerLogin(id, value),
        () => void cancelLogin(back),
        (message) => finishLogin(back, provider, type, message),
      );
      mode = { kind: "overlay", back, picker: view };
      notice = undefined;
      render();
      loginWatch = follow<LoginEvent>(client.api.login.$url(), (event) => view.apply(event));
    } catch (error) {
      fail(error);
    }
  };

  const answerLogin = async (id: number, value: string): Promise<void> => {
    try {
      await call(() => client.api.login.respond.$post({ json: { id, value } }));
    } catch (error) {
      fail(error);
    }
  };

  const cancelLogin = async (back: View): Promise<void> => {
    try {
      await call(() => client.api.login.abort.$post());
      swap(back);
    } catch (error) {
      swap(back);
      fail(error);
    }
  };

  const finishLogin = (
    back: View,
    provider: ProviderInfo,
    type: AuthType,
    message: string | undefined,
  ): void => {
    swap(back);
    notice =
      message ??
      (type === "oauth" ? `logged in to ${provider.name}` : `saved API key for ${provider.name}`);
    render();
  };

  /** Clear one view's draft from its store and the editor both. */
  const spend = (): void => {
    drafts.set(nameOf(place()), "");
    prompt.setText("");
  };

  const quit = (): void => {
    watching?.stop();
    tui.stop({ preserveScreen: false });
    process.exit(0);
  };

  /** Send one view's draft: a message to its conversation, or — from the composer — a fresh
   * trajectory. The draft leaves only when the host takes it; a failure leaves it typed, ready
   * to retry. */
  const send = async (from: View, text: string): Promise<void> => {
    const value = text.trim();
    if (value === "" || starting) return;
    starting = true;
    try {
      let opened: number | undefined;
      if (from.kind === "transcript") {
        await call(() =>
          client.api.conversations[":id"].messages.$post({
            param: { id: String(from.id) },
            json: { prompt: value },
          }),
        );
      } else {
        const cwd = freshCwd(undefined, from.cwd);
        const response = await call(() =>
          client.api.run.$post({
            json: {
              prompt: value,
              cwd,
              ...(from.model === undefined ? {} : { model: from.model }),
              ...(from.scope === undefined ? {} : { scope: from.scope.map((ref) => ({ ...ref })) }),
            },
          }),
        );
        opened = (await response.json()).conversation;
      }
      // Spent in the editor too, but only when it still shows the view that sent.
      if (nameOf(place()) === nameOf(from)) spend();
      else drafts.set(nameOf(from), "");
      if (opened !== undefined) swap({ kind: "transcript", id: opened });
      else {
        notice = undefined;
        render();
      }
    } catch (error) {
      fail(error);
    } finally {
      starting = false;
    }
  };

  /** Fork the open transcript toward `at` — an entry it inherits, or, without one, the empty
   * history before its first entry — landing `draft` in the fork's composer: a user entry cuts
   * before itself, so its text comes back editable, ready to resend. */
  const fork = async (
    source: number,
    at: EntryRecord["id"] | undefined,
    draft: string | undefined,
  ): Promise<void> => {
    try {
      const response = await call(() =>
        client.api.conversations[":id"].fork.$post({
          param: { id: String(source) },
          json: at === undefined ? {} : { at: Number(at) },
        }),
      );
      const { conversation } = await response.json();
      // Seeded before the swap: it lends the entering view its draft, which is the composer's text.
      if (draft !== undefined) drafts.set(nameOf({ kind: "transcript", id: conversation }), draft);
      swap({ kind: "transcript", id: conversation });
    } catch (error) {
      fail(error);
    }
  };

  const interrupt = async (id: number): Promise<void> => {
    try {
      await call(() => client.api.conversations[":id"].abort.$post({ param: { id: String(id) } }));
    } catch (error) {
      fail(error);
    }
  };

  /** Target the composer at a real host directory before a trajectory can start there. */
  const retarget = async (named: string | undefined): Promise<void> => {
    try {
      const cwd = leaving();
      const path = freshCwd(named, cwd);
      const response = await call(() => client.api.cwd.$post({ json: { path, cwd } }));
      composerEpoch += 1;
      updateComposer({ kind: "new", cwd: (await response.json()).cwd });
      spend();
      swap(composer);
    } catch (error) {
      fail(error);
    }
  };

  /** The commands that open a view; each spends the draft it was typed into. */
  const commands = new Map<string, () => void>([
    ["/list", showList],
    ["/model", () => void showModels(place())],
    ["/scoped-models", () => void showScopedModels(place())],
    ["/model-defaults", () => void showModelDefaults(place())],
    ["/thinking", () => void showThinking("conversation", place())],
    ["/login", () => void showLogin(place())],
    ["/tree", () => showTree(place())],
  ]);

  /** The host steps a transcript's stored scope atomically, so concurrent presses compose. */
  const cycleConversation = async (
    id: number,
    direction: "forward" | "backward",
  ): Promise<void> => {
    try {
      const response = await call(() =>
        client.api.conversations[":id"].model.cycle.$post({
          param: { id: String(id) },
          json: { direction },
        }),
      );
      const { model } = await response.json();
      if (openConversation() !== id) return;
      notice = `model ${modelName(model)}`;
      render();
    } catch (error) {
      if (openConversation() !== id) return;
      fail(error);
    }
  };

  /** The composer advances its own next-run scope locally, each press reading the model the one
   * before it left. A press that resolves after the composer was replaced lands nowhere. */
  let composerCycle: Promise<void> = Promise.resolve();
  const cycleFresh = (direction: "forward" | "backward"): void => {
    const epoch = composerEpoch;
    composerCycle = composerCycle.then(async () => {
      if (composerEpoch !== epoch) return;
      try {
        const settings = await readSettings();
        if (composerEpoch !== epoch) return;
        const effective = freshModels(composer, settings);
        const model = nextInScope(effective.scope, effective.model, direction);
        updateComposer({ ...composer, model });
        if (mode.kind !== "view" || mode.view.kind !== "new") return;
        notice = `model ${modelName(model)}`;
        render();
      } catch (error) {
        if (composerEpoch !== epoch || mode.kind !== "view" || mode.view.kind !== "new") return;
        fail(error);
      }
    });
  };

  prompt.onSubmit = (text: string): void => {
    const command = commands.get(text.trim());
    if (command !== undefined) {
      spend();
      command();
      return;
    }
    const fresh = /^\/new(?:\s+(.+))?$/.exec(text.trim());
    if (fresh !== null) {
      void retarget(fresh[1]);
      return;
    }
    void send(place(), text);
  };

  // Exit convention: ctrl+c clears the prompt and quits on a second press; ctrl+d quits on an
  // empty prompt, falling through to delete-forward when there is text.
  let lastCtrlC = 0;
  tui.addInputListener((data) => {
    // A kitty terminal reports both events of one press, and pi-tui filters releases only for
    // the focused component — without this, one ctrl+y would cycle twice and one ctrl+c would
    // quit on its own release.
    if (isKeyRelease(data)) return undefined;
    // The picker owns every key while it is open.
    if (mode.kind === "overlay") return undefined;
    // Ctrl+p steps the actual view's model forward, ctrl+shift+p backward. The list is not an
    // actual view: its selection is not a conversation to switch. A picker owns these keys itself.
    const modelDirection = matchesKey(data, "ctrl+shift+p")
      ? "backward"
      : matchesKey(data, "ctrl+p")
        ? "forward"
        : undefined;
    if (modelDirection !== undefined) {
      if (mode.kind === "view") {
        if (mode.view.kind === "transcript") void cycleConversation(mode.view.id, modelDirection);
        else cycleFresh(modelDirection);
      }
      return { consume: true };
    }
    if (matchesKey(data, "ctrl+c")) {
      const now = Date.now();
      if (now - lastCtrlC < 500) quit();
      else {
        lastCtrlC = now;
        spend();
        tui.requestRender();
      }
      return { consume: true };
    }
    if (matchesKey(data, "ctrl+d") && prompt.getText() === "") {
      quit();
      return { consume: true };
    }
    // Esc interrupts the open conversation's run, as pi's esc esc does. Only on an empty prompt:
    // with a draft, autocomplete may hold the Esc, and the fall-through keeps it the editor's.
    if (matchesKey(data, "escape") && prompt.getText() === "") {
      const id = openConversation();
      if (id !== undefined && streaming(id)) void interrupt(id);
    }
    // Ctrl+y and ctrl+o step through the ring — the drafted composer and the attention
    // conversations — wrapping, alt+tab-style. From a place not in the ring, or with nothing
    // needing attention, the key lands nowhere — still consumed. Ctrl+letters ride their own
    // byte in every terminal, where ctrl+tab is byte-identical to plain tab.
    const chords = [
      ["ctrl+y", 1],
      ["ctrl+o", -1],
    ] as const;
    const direction = chords.find(([key]) => matchesKey(data, key))?.[1];
    if (direction !== undefined) {
      const next = cycle(summaries, nameOf(place()), direction, composerDraft());
      if (next !== undefined) swap(next === "new" ? composer : { kind: "transcript", id: next });
      return { consume: true };
    }
    // Ctrl+l covers the screen with the list, minus `/list`'s spend: nothing was typed, so the
    // covered view keeps its draft. Pressed again, it puts that view back.
    if (matchesKey(data, "ctrl+l")) {
      if (mode.kind === "list") swap(mode.back);
      else showList();
      return { consume: true };
    }
    // In the list the home row steps it: n and e one line, y and o one root block — the plain
    // keys under their ctrl cousins, which walk the ring instead of the rows.
    if (mode.kind === "list") {
      const steps = [
        ["n", "line", 1],
        ["e", "line", -1],
        ["y", "root", -1],
        ["o", "root", 1],
      ] as const;
      const step = steps.find(([key]) => matchesKey(data, key));
      if (step !== undefined) {
        const id = stepList(summaries, mode.selected, step[1], step[2]);
        if (id !== undefined) {
          mode.selected = id;
          render();
        }
        return { consume: true };
      }
    }
    return undefined;
  });

  // The first frame needs no host, so the screen starts on it.
  render();
  tui.start();
  // A resize re-renders what stands, but the list sizes itself from the terminal and must be
  // rebuilt to fill the new one.
  const resize = (): void => render();
  process.stdout.on("resize", resize);

  // The first summaries are the verdict on the cursor: a stale cursor must land on a fresh
  // trajectory, never a dead view. Every frame after only refreshes the screen.
  const cursor = loadCursor();
  let restored = false;
  const stopSummaries = follow<readonly Summary[]>(client.api.conversations.$url(), (next) => {
    summaries = next;
    if (!restored) {
      restored = true;
      if (cursor !== undefined && summaries.some((summary) => summary.id === cursor))
        swap({ kind: "transcript", id: cursor });
    }
    render();
  });

  // The launch directory is a hint: a remote host may not have it. An explicit `/new` that
  // resolves first starts a new pending choice and wins over this slower answer.
  const launchEpoch = composerEpoch;
  void call(() => client.api.cwd.$post({ json: { path: process.cwd() } }))
    .then(async (response) => {
      const { cwd } = await response.json();
      if (composerEpoch !== launchEpoch) return;
      updateComposer({ ...composer, cwd });
      render();
    })
    .catch(() => undefined);

  return {
    close: () => {
      watching?.stop();
      loginWatch?.();
      stopSummaries();
      process.stdout.off("resize", resize);
      tui.stop({ preserveScreen: false });
    },
  };
}

function loadCursor(): number | undefined {
  let text: string;
  try {
    text = readFileSync(cursorFile(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const { conversation } = JSON.parse(text) as { conversation: number | null };
  return conversation ?? undefined;
}

function saveCursor(conversation: number | undefined): void {
  mkdirSync(dirname(cursorFile()), { recursive: true });
  writeFileSync(cursorFile(), JSON.stringify({ conversation: conversation ?? null }));
}

/** Where `/new` runs next: its named path, else the directory of the place it leaves. */
export function freshCwd(named: string | undefined, leaving: string | undefined): string {
  const cwd = named ?? leaving;
  if (cwd === undefined) throw new Error("choose a directory with /new <path>");
  return cwd;
}

/** What a conversation hands a fresh trajectory: a root's own directory, or for a child the
 * directory of the root it belongs to — a child's distinct directory is a worktree, and a `/new`
 * from a child continues the project, not its checkout. */
export function inheritCwd(summaries: readonly Summary[], id: number): string | undefined {
  const at = summaries.findIndex((summary) => summary.id === id);
  if (at === -1) return undefined;
  const root = summaries.slice(0, at + 1).findLast((summary) => summary.role === "root");
  if (root === undefined) throw new Error(`conversation #${id} has no root`);
  return root.cwd;
}

/** The list's rows, one line each read left to right: the root's place on its own row, the mark,
 * and the title. There is no right-hand column, so a title takes whatever the terminal has left. */
export function rows(summaries: readonly Summary[]): SelectItem[] {
  /** A root's place as a person reads it — its directory's own name — on its own row only. */
  const place = (summary: Summary): string | undefined =>
    summary.role === "root" && summary.cwd !== undefined ? basename(summary.cwd) : undefined;
  const places = summaries.map(place);
  // The column is as wide as the widest place in the list, and absent when no root has one yet:
  // a column of blanks would indent every row for nothing. On a child's row the column is blanks,
  // so the titles line up.
  const width = Math.max(0, ...places.map((name) => name?.length ?? 0));
  return summaries.map((summary, at) => {
    const name = places[at];
    const column =
      width === 0
        ? ""
        : `${name === undefined ? " ".repeat(width) : style.dim(name.padEnd(width))}  `;
    return { value: String(summary.id), label: `${column}${mark(summary)} ${summary.title}` };
  });
}

/** A child's role is explicit text; a root needs no label. */
function mark({ depth, streaming, attention, role }: Summary): string {
  const state = `${dot(streaming)} ${attention ? style.warning("!") : " "}`;
  const label = role === "root" ? "" : ` ${style.dim(`${role}:`)}`;
  return `${"  ".repeat(depth)}${state}${label}`;
}

/** The places that need a human as a ring: a drafted composer first, then the attention
 * conversations in the list's order. An empty composer is no place; from a place not in the
 * ring, the first attention forward and the last back; with none, nowhere. */
export function cycle(
  summaries: readonly Summary[],
  current: Name,
  direction: 1 | -1,
  draft: string,
): Name | undefined {
  const drafted = draft.trim() !== "";
  const attention = summaries.filter((summary) => summary.attention).map((summary) => summary.id);
  const ring: readonly Name[] = drafted ? ["new", ...attention] : attention;
  const at = ring.indexOf(current);
  if (at === -1) return attention.at(direction === 1 ? 0 : -1) ?? (drafted ? "new" : undefined);
  return ring[(at + direction + ring.length) % ring.length];
}

/** One step of the list's home row: a line is one entry, a root block is one root and its
 * children — landing on the neighboring block's root. */
export function stepList(
  summaries: readonly Summary[],
  current: number | undefined,
  move: "line" | "root",
  direction: 1 | -1,
): number | undefined {
  if (summaries.length === 0) return undefined;
  const from = Math.max(
    summaries.findIndex(({ id }) => id === current),
    0,
  );
  if (move === "line")
    return summaries[(from + direction + summaries.length) % summaries.length].id;
  const roots = [...summaries.keys()].filter((index) => summaries[index].role === "root");
  const block = roots.findLastIndex((start) => start <= from);
  return summaries[roots[(block + direction + roots.length) % roots.length]].id;
}

/** Fill the transcript's earlier and gap markers without throwing away its window-aware shape. */
async function loadMissing(
  history: ConversationTranscript,
  initial: TranscriptView,
): Promise<TranscriptView> {
  let view = initial;
  while (view.items[0]?.kind === "earlier") view = await history.loadEarlier(BACKGROUND_CONTEXT);
  for (;;) {
    const gap = view.items.find((item) => item.kind === "gap");
    if (gap === undefined) return view;
    view = await history.fillGap(gap, BACKGROUND_CONTEXT);
  }
}

type Frame = {
  readonly view: ConversationView;
  readonly stats?: Stats;
  readonly contextTokens: number;
};

/** Follow an SSE endpoint as typed frames, reconnecting whenever the host restarts. */
function follow<T>(url: URL, onFrame: (frame: T) => void): () => void {
  let stopped = false;
  let current: EventSource | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const attach = (): void => {
    if (stopped) return;
    const source = new EventSource(url);
    current = source;
    source.onmessage = (message) => onFrame(JSON.parse(message.data) as T);
    source.onerror = () => {
      source.close();
      retry = setTimeout(attach, RECONNECT_MS);
    };
  };
  attach();
  return () => {
    stopped = true;
    clearTimeout(retry);
    current?.close();
  };
}

/** Run one client call, retrying only a restarting one, and hand back the answer itself: the RPC
 * client already knows its shape, so a call site reads it as `.json()` rather than re-declaring it. */
async function call<O, S extends number, F extends ResponseFormat>(
  request: () => Promise<ClientResponse<O, S, F>>,
): Promise<ClientResponse<O, S, F>> {
  for (;;) {
    try {
      const response = await request();
      if (!response.ok)
        throw new Error(`host returned ${response.status}: ${await response.text()}`);
      return response;
    } catch (error) {
      // A restarting host refuses the connection; anything else is a real failure.
      if (!(error instanceof TypeError)) throw error;
      await delay(RECONNECT_MS);
    }
  }
}
