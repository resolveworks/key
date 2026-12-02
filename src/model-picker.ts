// One whole-catalog picker for the active model and the startup defaults.

import type { ModelRef } from "@earendil-works/pi-durable";
import { matchesKey, type TUI } from "@earendil-works/pi-tui";
import { FilterList } from "./filter-list.ts";
import {
  MODEL_TARGETS,
  type ModelInfo,
  type ModelSelections,
  type ModelTarget,
  modelKey,
  modelName,
  modelTargetLabel,
} from "./models.ts";
import { TabPicker } from "./role-picker.ts";
import { style } from "./theme.ts";

const ref = (model: ModelInfo): ModelRef => ({ provider: model.provider, modelId: model.id });

const searchText = ({ provider, id, name }: ModelInfo): string => `${provider}/${id} ${name}`;

const label = (model: ModelInfo): string => {
  const name = model.name === "" || model.name === model.id ? "" : ` (${model.name})`;
  return `${modelName(ref(model))}${name}`;
};

const empty = (query: string): string =>
  query === "" ? "no models available" : "no matching models";

type ModelPickerOptions = {
  readonly models: readonly ModelInfo[];
  readonly current?: ModelRef;
  readonly target: ModelTarget;
  readonly selections: ModelSelections;
  readonly onSelect: (model: ModelInfo) => void;
  readonly onSave: (target: ModelTarget, model: ModelInfo) => void;
  readonly onCancel: () => void;
};

export class ModelPicker extends TabPicker<ModelTarget> {
  #options: ModelPickerOptions;
  #selections: ModelSelections;
  #list: FilterList<ModelInfo>;

  constructor(tui: TUI, options: ModelPickerOptions) {
    super(tui, options.target, MODEL_TARGETS, modelTargetLabel, "model");
    this.#options = options;
    this.#selections = options.selections;
    this.#list = new FilterList(tui, {
      keyOf: (model) => modelKey(ref(model)),
      item: (model) => ({
        label: `${label(model)}${this.#isDefault(model) ? " (default)" : ""}`,
      }),
      search: searchText,
      empty,
      placeholder: "type to narrow",
      onSelect: options.onSelect,
      onCancel: options.onCancel,
    });
    this.#list.select(options.current === undefined ? undefined : modelKey(options.current));
    this.mount(
      this.#list,
      "enter chooses · ctrl+s saves default",
      `${style.muted("current")} ${options.current === undefined ? style.dim("(unset)") : style.accent(modelName(options.current))}`,
    );
    this.refresh();
  }

  /** Reflect a default the host accepted without changing the active model. */
  setDefault(target: ModelTarget, model: ModelRef): void {
    this.#selections = {
      ...this.#selections,
      [target]: { scope: this.#selections[target]?.scope ?? [], default: { ...model } },
    };
    this.refresh();
  }

  protected tabChanged(): void {
    const saved = this.#selections[this.tab]?.default;
    this.#list.select(saved === undefined ? undefined : modelKey(saved));
  }

  protected input(data: string): void {
    if (matchesKey(data, "ctrl+s")) {
      const selected = this.#list.selected;
      if (selected !== undefined) this.#options.onSave(this.tab, selected);
    } else {
      super.input(data);
    }
  }

  #isDefault(model: ModelInfo): boolean {
    const saved = this.#selections[this.tab]?.default;
    return saved !== undefined && modelKey(saved) === modelKey(ref(model));
  }

  protected refresh(): void {
    const saved = this.#selections[this.tab]?.default;
    this.setDetail(
      `${style.muted("default")} ${saved === undefined ? style.dim("(unset)") : style.accent(modelName(saved))}`,
    );
    this.#list.rebuild(this.#options.models);
  }
}
