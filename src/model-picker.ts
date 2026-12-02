// One whole-catalog picker for the active model and each role's startup default.

import type { ModelRef } from "@earendil-works/pi-durable";
import { matchesKey, type TUI } from "@earendil-works/pi-tui";
import { FilterList } from "./filter-list.ts";
import { type ModelInfo, modelKey, modelName, type Role, type RoleModels } from "./models.ts";
import { RolePicker } from "./role-picker.ts";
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
  readonly role: Role;
  readonly roles: RoleModels;
  readonly onSelect: (model: ModelInfo) => void;
  readonly onSave: (role: Role, model: ModelInfo) => void;
  readonly onCancel: () => void;
};

export class ModelPicker extends RolePicker {
  #options: ModelPickerOptions;
  #roles: RoleModels;
  #list: FilterList<ModelInfo>;

  constructor(tui: TUI, options: ModelPickerOptions) {
    super(tui, options.role);
    this.#options = options;
    this.#roles = options.roles;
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
  setDefault(role: Role, model: ModelRef): void {
    this.#roles = {
      ...this.#roles,
      [role]: { scope: this.#roles[role]?.scope ?? [], default: { ...model } },
    };
    this.refresh();
  }

  protected roleChanged(): void {
    const saved = this.#roles[this.role]?.default;
    this.#list.select(saved === undefined ? undefined : modelKey(saved));
  }

  protected input(data: string): void {
    if (matchesKey(data, "ctrl+s")) {
      const selected = this.#list.selected;
      if (selected !== undefined) this.#options.onSave(this.role, selected);
    } else {
      super.input(data);
    }
  }

  #isDefault(model: ModelInfo): boolean {
    const saved = this.#roles[this.role]?.default;
    return saved !== undefined && modelKey(saved) === modelKey(ref(model));
  }

  protected refresh(): void {
    const saved = this.#roles[this.role]?.default;
    this.setDetail(
      `${style.muted("default")} ${saved === undefined ? style.dim("(unset)") : style.accent(modelName(saved))}`,
    );
    this.#list.rebuild(this.#options.models);
  }
}
