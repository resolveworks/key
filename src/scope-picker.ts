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
  type ScopeEdit,
  scopeEdit,
} from "./models.ts";
import { TabPicker } from "./role-picker.ts";
import { style } from "./theme.ts";

type TargetState = {
  readonly default?: ModelRef;
  draft: ModelRef[];
  saved: readonly ModelRef[];
};

const refOf = (model: ModelInfo): ModelRef => ({ provider: model.provider, modelId: model.id });

const keyOf = (model: ModelInfo): string => modelKey(refOf(model));

const draftFor = (selection?: ModelSelection): TargetState => ({
  default: selection?.default,
  draft: [...(selection?.scope ?? [])],
  saved: selection?.scope ?? [],
});

const sameScope = (a: readonly ModelRef[], b: readonly ModelRef[]): boolean =>
  a.length === b.length && a.every((ref, index) => modelKey(ref) === modelKey(b[index]));

const modelLabel = (model: ModelInfo): string => {
  const name = model.name === "" || model.name === model.id ? "" : ` (${model.name})`;
  return `${model.id}${name} [${model.provider}]`;
};

const searchText = ({ provider, id, name }: ModelInfo): string =>
  `${provider} ${provider}/${id} ${id} ${name}`;

export class ScopePicker extends TabPicker<ModelTarget> {
  #models: readonly ModelInfo[];
  #states: Record<ModelTarget, TargetState>;
  #onSave: (target: ModelTarget, edit: ScopeEdit) => void;
  #list: FilterList<ModelInfo>;

  constructor(
    tui: TUI,
    models: readonly ModelInfo[],
    selections: ModelSelections,
    onSave: (target: ModelTarget, edit: ScopeEdit) => void,
    onCancel: () => void,
  ) {
    super(tui, "root", MODEL_TARGETS, modelTargetLabel, "model");
    this.#models = models;
    this.#states = { root: draftFor(selections.root), subagent: draftFor(selections.subagent) };
    this.#onSave = onSave;
    this.#list = new FilterList(tui, {
      keyOf,
      item: (model) => ({ label: this.#rowLabel(model) }),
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
    state.draft = [...scope];
    state.saved = scope;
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
    const { saved, draft } = this.#state;
    this.#onSave(this.tab, scopeEdit(saved, [...draft]));
  }

  #toggleMember(): void {
    const model = this.#list.selected;
    if (model === undefined) return;
    const draft = this.#state.draft;
    const key = keyOf(model);
    const index = draft.findIndex((ref) => modelKey(ref) === key);
    if (index < 0) draft.push(refOf(model));
    else draft.splice(index, 1);
    this.refresh();
  }

  #toggleProvider(): void {
    const selected = this.#list.selected;
    if (selected === undefined) return;
    const providerModels = this.#models.filter((model) => model.provider === selected.provider);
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
    const model = this.#list.selected;
    if (model === undefined) return;
    const draft = this.#state.draft;
    const key = keyOf(model);
    const index = draft.findIndex((ref) => modelKey(ref) === key);
    if (index < 0) return;
    const next = index + delta;
    if (next < 0 || next >= draft.length) return;
    [draft[index], draft[next]] = [draft[next], draft[index]];
    this.#list.select(key);
    this.refresh();
  }

  #rowLabel(model: ModelInfo): string {
    const state = this.#state;
    const key = keyOf(model);
    const preferred = state.default !== undefined && modelKey(state.default) === key;
    const member = state.draft.some((ref) => modelKey(ref) === key) ? "[x]" : "[ ]";
    return `${member} ${modelLabel(model)}${preferred ? " (default)" : ""}`;
  }

  protected refresh(): void {
    const state = this.#state;
    const detail = state.default === undefined ? "(unset)" : modelName(state.default);
    const dirty = sameScope(state.draft, state.saved) ? "" : " · unsaved";
    this.setDetail(
      `${style.muted("default")} ${style.accent(detail)}  ${style.muted(`${state.draft.length} scoped${dirty}`)}`,
    );
    const rank = new Map(state.draft.map((ref, index) => [modelKey(ref), index]));
    const position = (model: ModelInfo) => rank.get(keyOf(model)) ?? rank.size;
    this.#list.rebuild(this.#models.toSorted((a, b) => position(a) - position(b)));
  }
}
