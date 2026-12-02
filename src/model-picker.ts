// One whole-catalog picker for the active model and each role's startup default.

import type { ModelRef } from "@earendil-works/pi-durable";
import {
  Container,
  type Focusable,
  getKeybindings,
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

export class ModelPicker extends Container implements Focusable {
  readonly capturesViewportInput = true;

  #options: ModelPickerOptions;
  #roles: RoleModels;
  #index: number;
  #header = new Text("", 0, 0);
  #list: FilterList<ModelInfo>;

  constructor(tui: TUI, options: ModelPickerOptions) {
    super();
    this.#options = options;
    this.#roles = options.roles;
    this.#index = ROLES.indexOf(options.role);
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
    this.addChild(new Spacer(1));
    this.addChild(
      new Text(
        `${style.muted("current")} ${options.current === undefined ? style.dim("(unset)") : style.accent(modelName(options.current))}`,
        0,
        0,
      ),
    );
    this.addChild(this.#header);
    this.addChild(this.#list);
    this.addChild(new Spacer(1));
    this.addChild(
      new Text(style.muted("enter chooses · tab role · ctrl+s saves default · esc closes"), 0, 0),
    );
    this.#refresh();
  }

  get focused(): boolean {
    return this.#list.focused;
  }

  set focused(value: boolean) {
    this.#list.focused = value;
  }

  /** Reflect a default the host accepted without changing the active model. */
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
      const saved = this.#roles[this.#role]?.default;
      this.#list.select(saved === undefined ? undefined : modelKey(saved));
      this.#refresh();
    } else if (matchesKey(data, "ctrl+s")) {
      const selected = this.#list.selected;
      if (selected !== undefined) this.#options.onSave(this.#role, selected);
    } else {
      this.#list.handleInput(data);
    }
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
    this.#list.rebuild(this.#options.models);
  }
}
