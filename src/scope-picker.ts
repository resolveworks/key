// The scope picker: one catalog, four target tabs, every scope edited as a draft until saved.

import type { ModelRef } from "@earendil-works/pi-durable";
import {
  Container,
  type Focusable,
  fuzzyFilter,
  getKeybindings,
  Input,
  Key,
  matchesKey,
  SelectList,
  Spacer,
  Text,
  type TUI,
} from "@earendil-works/pi-tui";
import { type ModelInfo, modelKey, modelName, type Role } from "./models.ts";
import { LAYOUT, selectTheme, style } from "./theme.ts";

export type ScopeTargetId = "current" | Role;

export type ScopeSelection = {
  readonly scope: readonly ModelRef[];
  readonly default?: ModelRef;
};

export type ScopeTarget = ScopeSelection & {
  readonly id: ScopeTargetId;
  readonly label: string;
  readonly current?: ModelRef;
};

type Draft = {
  scope: ModelRef[];
  default?: ModelRef;
};

type TargetState = ScopeTarget & {
  draft: Draft;
  saved: Draft;
};

type Row = {
  readonly ref: ModelRef;
  readonly model: ModelInfo | undefined;
};

const MAX_VISIBLE = 12;

const refOf = (model: ModelInfo): ModelRef => ({ provider: model.provider, modelId: model.id });

const clone = (selection: ScopeSelection): Draft => ({
  scope: selection.scope.map((ref) => ({ ...ref })),
  ...(selection.default === undefined ? {} : { default: { ...selection.default } }),
});

const sameSelection = (a: ScopeSelection, b: ScopeSelection): boolean =>
  a.scope.length === b.scope.length &&
  a.scope.every((ref, index) => modelKey(ref) === modelKey(b.scope[index])) &&
  (a.default === undefined
    ? b.default === undefined
    : b.default !== undefined && modelKey(a.default) === modelKey(b.default));

const modelLabel = (model: ModelInfo): string => {
  const name = model.name === "" || model.name === model.id ? "" : ` (${model.name})`;
  return `${model.id}${name} [${model.provider}]`;
};

const searchText = (row: Row): string =>
  row.model === undefined
    ? modelName(row.ref)
    : `${row.model.provider} ${row.model.provider}/${row.model.id} ${row.model.id}${row.model.name === "" ? "" : ` ${row.model.name}`}`;

export class ScopePicker extends Container implements Focusable {
  readonly capturesViewportInput = true;

  #tui: TUI;
  #models: readonly ModelInfo[];
  #states: readonly TargetState[];
  #index: number;
  #onSave: (target: ScopeTargetId, selection: ScopeSelection) => void;
  #onCancel: () => void;
  #header = new Text("", 0, 0);
  #hint = new Text("", 0, 0);
  #search = new Input({
    prompt: "  filter ",
    placeholder: "type to narrow",
    placeholderStyle: style.dim,
  });
  #listContainer = new Container();
  #list: SelectList | undefined;
  #rows: readonly Row[] = [];
  #selectedKey: string | undefined;

  constructor(
    tui: TUI,
    models: readonly ModelInfo[],
    targets: readonly ScopeTarget[],
    initial: ScopeTargetId,
    onSave: (target: ScopeTargetId, selection: ScopeSelection) => void,
    onCancel: () => void,
  ) {
    super();
    const index = targets.findIndex((target) => target.id === initial);
    if (index < 0) throw new Error(`no scope target ${initial}`);
    this.#tui = tui;
    this.#models = models;
    this.#states = targets.map((target) => ({
      ...target,
      draft: clone(target),
      saved: clone(target),
    }));
    this.#index = index;
    this.#onSave = onSave;
    this.#onCancel = onCancel;
    this.addChild(new Spacer(1));
    this.addChild(this.#header);
    this.addChild(this.#search);
    this.addChild(new Spacer(1));
    this.addChild(this.#listContainer);
    this.addChild(new Spacer(1));
    this.addChild(this.#hint);
    this.#refresh();
  }

  get focused(): boolean {
    return this.#search.focused;
  }

  set focused(value: boolean) {
    this.#search.focused = value;
  }

  /** Reflect a save the host accepted. */
  setSaved(target: ScopeTargetId, selection: ScopeSelection): void {
    const state = this.#states.find((candidate) => candidate.id === target);
    if (state === undefined) throw new Error(`no scope target ${target}`);
    state.draft = clone(selection);
    state.saved = clone(state.draft);
    this.#refresh();
  }

  handleInput(data: string): void {
    const kb = getKeybindings();
    if (matchesKey(data, Key.ctrl("s"))) {
      this.#save();
      return;
    }
    if (matchesKey(data, Key.ctrl("d"))) {
      this.#selectDefault();
      return;
    }
    if (matchesKey(data, Key.ctrl("p"))) {
      this.#toggleProvider();
      return;
    }
    if (matchesKey(data, Key.ctrl("a"))) {
      this.#enableAll();
      return;
    }
    if (matchesKey(data, Key.ctrl("x"))) {
      this.#clear();
      return;
    }
    if (matchesKey(data, Key.alt("up"))) {
      this.#move(-1);
      return;
    }
    if (matchesKey(data, Key.alt("down"))) {
      this.#move(1);
      return;
    }
    if (kb.matches(data, "tui.input.tab")) {
      this.#index = (this.#index + 1) % this.#states.length;
      this.#refresh();
      return;
    }
    if (
      kb.matches(data, "tui.select.up") ||
      kb.matches(data, "tui.select.down") ||
      kb.matches(data, "tui.select.pageUp") ||
      kb.matches(data, "tui.select.pageDown") ||
      kb.matches(data, "tui.select.confirm") ||
      kb.matches(data, "tui.select.cancel")
    ) {
      this.#list?.handleInput(data);
      return;
    }
    const previous = this.#search.getValue();
    this.#search.handleInput(data);
    if (this.#search.getValue() === previous) return;
    this.#selectedKey = undefined;
    this.#refresh();
  }

  get #state(): TargetState {
    return this.#states[this.#index];
  }

  #save(): void {
    this.#onSave(this.#state.id, clone(this.#state.draft));
  }

  #selectDefault(): void {
    if (this.#state.id === "current") return;
    const row = this.#selectedRow();
    if (row === undefined) return;
    const draft = this.#state.draft;
    draft.default = { ...row.ref };
    const key = modelKey(row.ref);
    if (!draft.scope.some((ref) => modelKey(ref) === key)) draft.scope.push({ ...row.ref });
    this.#refresh();
  }

  #toggleMember(): void {
    const row = this.#selectedRow();
    if (row === undefined) return;
    const draft = this.#state.draft;
    const key = modelKey(row.ref);
    const index = draft.scope.findIndex((ref) => modelKey(ref) === key);
    if (index < 0) draft.scope.push({ ...row.ref });
    else draft.scope.splice(index, 1);
    this.#refresh();
  }

  #toggleProvider(): void {
    const row = this.#selectedRow();
    if (row?.model === undefined) return;
    const provider = row.model.provider;
    const providerModels = this.#models.filter((model) => model.provider === provider);
    const draft = this.#state.draft;
    const present = new Set(draft.scope.map(modelKey));
    const keys = providerModels.map((model) => modelKey(refOf(model)));
    if (keys.every((key) => present.has(key))) {
      const removed = new Set(keys);
      draft.scope = draft.scope.filter((ref) => !removed.has(modelKey(ref)));
    } else {
      for (const model of providerModels) {
        const ref = refOf(model);
        const key = modelKey(ref);
        if (present.has(key)) continue;
        present.add(key);
        draft.scope.push(ref);
      }
    }
    this.#refresh();
  }

  #enableAll(): void {
    const draft = this.#state.draft;
    const present = new Set(draft.scope.map(modelKey));
    for (const model of this.#models) {
      const ref = refOf(model);
      const key = modelKey(ref);
      if (present.has(key)) continue;
      present.add(key);
      draft.scope.push(ref);
    }
    this.#refresh();
  }

  #clear(): void {
    this.#state.draft.scope = [];
    this.#refresh();
  }

  #move(delta: -1 | 1): void {
    const row = this.#selectedRow();
    if (row === undefined) return;
    const draft = this.#state.draft;
    const key = modelKey(row.ref);
    const index = draft.scope.findIndex((ref) => modelKey(ref) === key);
    if (index < 0) return;
    const next = index + delta;
    if (next < 0 || next >= draft.scope.length) return;
    [draft.scope[index], draft.scope[next]] = [draft.scope[next], draft.scope[index]];
    this.#selectedKey = key;
    this.#refresh();
  }

  #selectedRow(): Row | undefined {
    const key = this.#list?.getSelectedItem()?.value;
    return key === undefined ? undefined : this.#rows.find((row) => modelKey(row.ref) === key);
  }

  #rowsFor(state: TargetState): readonly Row[] {
    const rows: Row[] = [];
    const seen = new Set<string>();
    const byKey = new Map(this.#models.map((model) => [modelKey(refOf(model)), model] as const));
    const push = (ref: ModelRef): void => {
      const key = modelKey(ref);
      if (seen.has(key)) return;
      seen.add(key);
      rows.push({ ref: { ...ref }, model: byKey.get(key) });
    };
    for (const ref of state.draft.scope) push(ref);
    for (const model of this.#models) push(refOf(model));
    if (state.current !== undefined) push(state.current);
    if (state.draft.default !== undefined) push(state.draft.default);
    return rows;
  }

  #rowLabel(row: Row, state: TargetState): string {
    const key = modelKey(row.ref);
    const marks = [
      state.draft.default !== undefined && modelKey(state.draft.default) === key
        ? "default"
        : undefined,
      state.current !== undefined && modelKey(state.current) === key ? "current" : undefined,
      row.model === undefined ? "unavailable" : undefined,
    ].filter((mark) => mark !== undefined);
    const member = state.draft.scope.some((ref) => modelKey(ref) === key) ? "[x]" : "[ ]";
    const label = row.model === undefined ? modelName(row.ref) : modelLabel(row.model);
    return `${member} ${label}${marks.length === 0 ? "" : ` (${marks.join(", ")})`}`;
  }

  #headerText(state: TargetState): string {
    const tabs = this.#states
      .map((candidate) =>
        candidate.id === state.id
          ? style.accent(`[${candidate.label}]`)
          : style.muted(candidate.label),
      )
      .join("  ");
    const detail =
      state.id === "current"
        ? `current ${state.current === undefined ? "(none)" : modelName(state.current)}`
        : `default ${state.draft.default === undefined ? "(unset)" : modelName(state.draft.default)}`;
    const dirty = sameSelection(state.draft, state.saved) ? "" : " · unsaved";
    return `${style.muted("scope")}  ${tabs}  ${style.muted("·")}  ${style.accent(detail)}  ${style.muted(`${state.draft.scope.length} scoped${dirty}`)}`;
  }

  #hintText(state: TargetState): string {
    const keys = [
      "tab target",
      "enter toggle",
      state.id === "current" ? undefined : "ctrl+d default",
      "ctrl+p provider",
      "ctrl+a all",
      "ctrl+x clear",
      "alt+up/down reorder",
      "ctrl+s save",
      "esc cancel",
    ].filter((key) => key !== undefined);
    return style.muted(keys.join(" · "));
  }

  #refresh(): void {
    const state = this.#state;
    const rows = this.#rowsFor(state);
    this.#rows = rows;
    const query = this.#search.getValue().trim();
    const filtered = query === "" ? rows : fuzzyFilter([...rows], query, (row) => searchText(row));
    const list = new SelectList(
      filtered.map((row) => ({
        value: modelKey(row.ref),
        label: this.#rowLabel(row, state),
      })),
      MAX_VISIBLE,
      selectTheme,
      LAYOUT,
    );
    const index = Math.max(
      filtered.findIndex((row) => modelKey(row.ref) === this.#selectedKey),
      0,
    );
    list.setSelectedIndex(index);
    list.onSelectionChange = (entry) => {
      this.#selectedKey = entry.value;
    };
    list.onSelect = () => this.#toggleMember();
    list.onCancel = this.#onCancel;
    this.#list = list;
    const selected = filtered[index];
    this.#selectedKey = selected === undefined ? undefined : modelKey(selected.ref);
    this.#listContainer.clear();
    this.#listContainer.addChild(
      filtered.length === 0
        ? new Text(
            style.dim(`  ${query === "" ? "no models available" : "no matching models"}`),
            0,
            0,
          )
        : list,
    );
    this.#header.setText(this.#headerText(state));
    this.#hint.setText(this.#hintText(state));
    this.#tui.requestRender();
  }
}
