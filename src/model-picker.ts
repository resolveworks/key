// The current-model picker over the whole catalog, and the role-default picker tabbed across the
// three roles.

import type { ModelRef } from "@earendil-works/pi-durable";
import {
  Container,
  type Focusable,
  getKeybindings,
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
  readonly onSelect: (model: ModelInfo) => void;
  readonly onCancel: () => void;
};

export class ModelPicker extends Container implements Focusable {
  readonly capturesViewportInput = true;

  #header = new Text("", 0, 0);
  #hint = new Text("", 0, 0);
  #list: FilterList<ModelInfo>;

  constructor(tui: TUI, options: ModelPickerOptions) {
    super();
    this.#header.setText(
      `${style.muted("current")} ${options.current === undefined ? style.dim("(unset)") : style.accent(modelName(options.current))}`,
    );
    this.#hint.setText(style.muted("enter chooses · esc closes"));
    this.#list = new FilterList(tui, {
      keyOf: (model) => modelKey(ref(model)),
      item: (model) => ({ label: label(model) }),
      search: searchText,
      empty,
      placeholder: "type to narrow",
      onSelect: options.onSelect,
      onCancel: options.onCancel,
    });
    this.#list.select(options.current === undefined ? undefined : modelKey(options.current));
    this.#list.rebuild(options.models);
    this.addChild(new Spacer(1));
    this.addChild(this.#header);
    this.addChild(this.#list);
    this.addChild(new Spacer(1));
    this.addChild(this.#hint);
  }

  get focused(): boolean {
    return this.#list.focused;
  }

  set focused(value: boolean) {
    this.#list.focused = value;
  }

  handleInput(data: string): void {
    this.#list.handleInput(data);
  }
}

type DefaultPickerOptions = {
  readonly models: readonly ModelInfo[];
  readonly roles: RoleModels;
  readonly onSave: (role: Role, model: ModelInfo) => void;
  readonly onCancel: () => void;
};

/** One role's default at a time: tab picks the role, enter saves the highlighted model for it. */
export class DefaultPicker extends Container implements Focusable {
  readonly capturesViewportInput = true;

  #models: readonly ModelInfo[];
  #roles: RoleModels;
  #index = 0;
  #onSave: (role: Role, model: ModelInfo) => void;
  #header = new Text("", 0, 0);
  #hint = new Text("", 0, 0);
  #list: FilterList<ModelInfo>;

  constructor(tui: TUI, options: DefaultPickerOptions) {
    super();
    this.#models = options.models;
    this.#roles = options.roles;
    this.#onSave = options.onSave;
    this.#list = new FilterList(tui, {
      keyOf: (model) => modelKey(ref(model)),
      item: (model) => ({
        label: `${label(model)}${this.#isDefault(model) ? " (default)" : ""}`,
      }),
      search: searchText,
      empty,
      placeholder: "type to narrow",
      onSelect: (model) => this.#onSave(this.#role, model),
      onCancel: options.onCancel,
    });
    this.#hint.setText(style.muted("tab role · enter saves default · esc closes"));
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

  /** Reflect a default the host accepted. */
  setDefault(role: Role, model: ModelRef): void {
    this.#roles = {
      ...this.#roles,
      [role]: { scope: this.#roles[role]?.scope ?? [], default: { ...model } },
    };
    this.#refresh();
  }

  handleInput(data: string): void {
    if (getKeybindings().matches(data, "tui.input.tab")) {
      this.#index = (this.#index + 1) % ROLES.length;
      this.#refresh();
      return;
    }
    this.#list.handleInput(data);
  }

  get #role(): Role {
    return ROLES[this.#index];
  }

  #isDefault(model: ModelInfo): boolean {
    const saved = this.#roles[this.#role]?.default;
    return saved !== undefined && modelKey(saved) === modelKey(ref(model));
  }

  #refresh(): void {
    const saved = this.#roles[this.#role]?.default;
    const tabs = ROLES.map((role) =>
      role === this.#role ? style.accent(`[${roleLabel(role)}]`) : style.muted(roleLabel(role)),
    ).join("  ");
    this.#header.setText(
      `${style.muted("role")}  ${tabs}  ${style.muted("·")}  ${style.muted("default")} ${saved === undefined ? style.dim("(unset)") : style.accent(modelName(saved))}`,
    );
    this.#list.select(saved === undefined ? undefined : modelKey(saved));
    this.#list.rebuild(this.#models);
  }
}
