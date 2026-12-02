// One catalog, two shortlists, each edited as a draft until saved.

import type { ModelRef } from "@earendil-works/pi-durable";
import { Key, matchesKey, type TUI } from "@earendil-works/pi-tui";
import { FilterList } from "./filter-list.ts";
import {
  MODEL_TARGETS,
  type ModelInfo,
  type ModelSelection,
  type ModelSelections,
  type ModelTarget,
  modelKey,
  modelName,
  modelTargetLabel,
} from "./models.ts";
import { TabPicker } from "./role-picker.ts";
import { style } from "./theme.ts";

type TargetState = {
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

const draftFor = (selection?: ModelSelection): TargetState => ({
  default: selection?.default,
  draft: cloneScope(selection?.scope ?? []),
  saved: cloneScope(selection?.scope ?? []),
});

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

export class ScopePicker extends TabPicker<ModelTarget> {
  #models: readonly ModelInfo[];
  #states: Record<ModelTarget, TargetState>;
  #onSave: (target: ModelTarget, scope: readonly ModelRef[]) => void;
  #list: FilterList<Row>;

  constructor(
    tui: TUI,
    models: readonly ModelInfo[],
    selections: ModelSelections,
    onSave: (target: ModelTarget, scope: readonly ModelRef[]) => void,
    onCancel: () => void,
  ) {
    super(tui, "root", MODEL_TARGETS, modelTargetLabel, "model");
    this.#models = models;
    this.#states = { root: draftFor(selections.root), subagent: draftFor(selections.subagent) };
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
    this.mount(
      this.#list,
      "enter toggle · ctrl+p provider · ctrl+a all · ctrl+x clear · alt+up/down reorder · ctrl+s save",
    );
    this.refresh();
  }

  /** Reflect a scope the host accepted. */
  setSaved(target: ModelTarget, scope: readonly ModelRef[]): void {
    const state = this.#states[target];
    state.draft = cloneScope(scope);
    state.saved = cloneScope(scope);
    this.refresh();
  }

  protected input(data: string): void {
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
    super.input(data);
  }

  get #state(): TargetState {
    return this.#states[this.tab];
  }

  #save(): void {
    this.#onSave(this.tab, cloneScope(this.#state.draft));
  }

  #toggleMember(): void {
    const row = this.#list.selected;
    if (row === undefined) return;
    const draft = this.#state.draft;
    const key = modelKey(row.ref);
    const index = draft.findIndex((ref) => modelKey(ref) === key);
    if (index < 0) draft.push({ ...row.ref });
    else draft.splice(index, 1);
    this.refresh();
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
    this.refresh();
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
    this.refresh();
  }

  #clear(): void {
    this.#state.draft = [];
    this.refresh();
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
    this.refresh();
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

  protected refresh(): void {
    const state = this.#state;
    const detail = state.default === undefined ? "(unset)" : modelName(state.default);
    const dirty = sameScope(state.draft, state.saved) ? "" : " · unsaved";
    this.setDetail(
      `${style.muted("default")} ${style.accent(detail)}  ${style.muted(`${state.draft.length} scoped${dirty}`)}`,
    );
    this.#list.rebuild(this.#rowsFor(state));
  }
}
