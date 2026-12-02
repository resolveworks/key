// The role scope picker: one catalog, three role tabs, every shortlist edited as a draft until
// saved.

import type { ModelRef } from "@earendil-works/pi-durable";
import {
  Container,
  type Focusable,
  getKeybindings,
  Key,
  matchesKey,
  Spacer,
  Text,
  type TUI,
} from "@earendil-works/pi-tui";
import { FilterList } from "./filter-list.ts";
import {
  type ModelInfo,
  modelKey,
  modelName,
  ROLES,
  type Role,
  type RoleModels,
  roleLabel,
} from "./models.ts";
import { style } from "./theme.ts";

type TargetState = {
  readonly role: Role;
  readonly label: string;
  readonly default?: ModelRef;
  draft: ModelRef[];
  saved: ModelRef[];
};

type Row = {
  readonly ref: ModelRef;
  readonly model: ModelInfo | undefined;
};

const refOf = (model: ModelInfo): ModelRef => ({ provider: model.provider, modelId: model.id });

const cloneScope = (scope: readonly ModelRef[]): ModelRef[] => scope.map((ref) => ({ ...ref }));

const sameScope = (a: readonly ModelRef[], b: readonly ModelRef[]): boolean =>
  a.length === b.length && a.every((ref, index) => modelKey(ref) === modelKey(b[index]));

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

  #models: readonly ModelInfo[];
  #states: readonly TargetState[];
  #index = 0;
  #onSave: (target: Role, scope: readonly ModelRef[]) => void;
  #header = new Text("", 0, 0);
  #hint = new Text("", 0, 0);
  #list: FilterList<Row>;

  constructor(
    tui: TUI,
    models: readonly ModelInfo[],
    roles: RoleModels,
    onSave: (target: Role, scope: readonly ModelRef[]) => void,
    onCancel: () => void,
  ) {
    super();
    this.#models = models;
    this.#states = ROLES.map((role) => {
      const configured = roles[role];
      return {
        role,
        label: roleLabel(role),
        ...(configured?.default === undefined ? {} : { default: configured.default }),
        draft: cloneScope(configured?.scope ?? []),
        saved: cloneScope(configured?.scope ?? []),
      };
    });
    this.#onSave = onSave;
    this.#list = new FilterList(tui, {
      keyOf: (row) => modelKey(row.ref),
      item: (row) => ({ label: this.#rowLabel(row) }),
      search: searchText,
      empty: (query) => (query === "" ? "no models available" : "no matching models"),
      placeholder: "type to narrow",
      onSelect: () => this.#toggleMember(),
      onCancel,
    });
    this.addChild(new Spacer(1));
    this.addChild(this.#header);
    this.addChild(this.#list);
    this.addChild(new Spacer(1));
    this.addChild(this.#hint);
    this.#refresh();
  }

  get focused(): boolean {
    return this.#list.focused;
  }

  set focused(value: boolean) {
    this.#list.focused = value;
  }

  /** Reflect a scope the host accepted. */
  setSaved(target: Role, scope: readonly ModelRef[]): void {
    const state = this.#states.find((candidate) => candidate.role === target);
    if (state === undefined) throw new Error(`no role target ${target}`);
    state.draft = cloneScope(scope);
    state.saved = cloneScope(scope);
    this.#refresh();
  }

  handleInput(data: string): void {
    const kb = getKeybindings();
    if (matchesKey(data, Key.ctrl("s"))) {
      this.#save();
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
    this.#list.handleInput(data);
  }

  get #state(): TargetState {
    return this.#states[this.#index];
  }

  #save(): void {
    this.#onSave(this.#state.role, cloneScope(this.#state.draft));
  }

  #toggleMember(): void {
    const row = this.#list.selected;
    if (row === undefined) return;
    const draft = this.#state.draft;
    const key = modelKey(row.ref);
    const index = draft.findIndex((ref) => modelKey(ref) === key);
    if (index < 0) draft.push({ ...row.ref });
    else draft.splice(index, 1);
    this.#refresh();
  }

  #toggleProvider(): void {
    const row = this.#list.selected;
    if (row?.model === undefined) return;
    const provider = row.model.provider;
    const providerModels = this.#models.filter((model) => model.provider === provider);
    const draft = this.#state.draft;
    const present = new Set(draft.map(modelKey));
    const keys = providerModels.map((model) => modelKey(refOf(model)));
    if (keys.every((key) => present.has(key))) {
      const removed = new Set(keys);
      this.#state.draft = draft.filter((ref) => !removed.has(modelKey(ref)));
    } else {
      for (const model of providerModels) {
        const ref = refOf(model);
        const key = modelKey(ref);
        if (present.has(key)) continue;
        present.add(key);
        draft.push(ref);
      }
    }
    this.#refresh();
  }

  #enableAll(): void {
    const draft = this.#state.draft;
    const present = new Set(draft.map(modelKey));
    for (const model of this.#models) {
      const ref = refOf(model);
      const key = modelKey(ref);
      if (present.has(key)) continue;
      present.add(key);
      draft.push(ref);
    }
    this.#refresh();
  }

  #clear(): void {
    this.#state.draft = [];
    this.#refresh();
  }

  #move(delta: -1 | 1): void {
    const row = this.#list.selected;
    if (row === undefined) return;
    const draft = this.#state.draft;
    const key = modelKey(row.ref);
    const index = draft.findIndex((ref) => modelKey(ref) === key);
    if (index < 0) return;
    const next = index + delta;
    if (next < 0 || next >= draft.length) return;
    [draft[index], draft[next]] = [draft[next], draft[index]];
    this.#list.select(key);
    this.#refresh();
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
    for (const ref of state.draft) push(ref);
    for (const model of this.#models) push(refOf(model));
    return rows;
  }

  #rowLabel(row: Row): string {
    const state = this.#state;
    const key = modelKey(row.ref);
    const marks = [
      state.default !== undefined && modelKey(state.default) === key ? "default" : undefined,
      row.model === undefined ? "unavailable" : undefined,
    ].filter((mark) => mark !== undefined);
    const member = state.draft.some((ref) => modelKey(ref) === key) ? "[x]" : "[ ]";
    const label = row.model === undefined ? modelName(row.ref) : modelLabel(row.model);
    return `${member} ${label}${marks.length === 0 ? "" : ` (${marks.join(", ")})`}`;
  }

  #headerText(state: TargetState): string {
    const tabs = this.#states
      .map((candidate) =>
        candidate.role === state.role
          ? style.accent(`[${candidate.label}]`)
          : style.muted(candidate.label),
      )
      .join("  ");
    const detail = state.default === undefined ? "(unset)" : modelName(state.default);
    const dirty = sameScope(state.draft, state.saved) ? "" : " · unsaved";
    return `${style.muted("scope")}  ${tabs}  ${style.muted("·")}  ${style.muted("default")} ${style.accent(detail)}  ${style.muted(`${state.draft.length} scoped${dirty}`)}`;
  }

  #hintText(): string {
    const keys = [
      "tab role",
      "enter toggle",
      "ctrl+p provider",
      "ctrl+a all",
      "ctrl+x clear",
      "alt+up/down reorder",
      "ctrl+s save",
      "esc cancel",
    ];
    return style.muted(keys.join(" · "));
  }

  #refresh(): void {
    const state = this.#state;
    this.#header.setText(this.#headerText(state));
    this.#hint.setText(this.#hintText());
    this.#list.rebuild(this.#rowsFor(state));
  }
}
