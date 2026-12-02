// The model picker: the models a conversation may run, the one it runs now, and the role default
// saving that choice would write.

import type { ModelRef } from "@earendil-works/pi-durable";
import {
  Container,
  type Focusable,
  fuzzyFilter,
  getKeybindings,
  Input,
  matchesKey,
  SelectList,
  Spacer,
  Text,
  type TUI,
} from "@earendil-works/pi-tui";
import { type ModelInfo, modelKey, modelName, type Role, roleLabel } from "./models.ts";
import { LAYOUT, selectTheme, style } from "./theme.ts";

const MAX_VISIBLE = 12;

const ref = (model: ModelInfo): ModelRef => ({ provider: model.provider, modelId: model.id });

const searchText = ({ provider, id, name }: ModelInfo): string => `${provider}/${id} ${name}`;

const label = (model: ModelInfo): string => {
  const name = model.name === "" || model.name === model.id ? "" : ` (${model.name})`;
  return `${modelName(ref(model))}${name}`;
};

type ModelPickerOptions = {
  readonly models: readonly ModelInfo[];
  readonly current: ModelRef;
  readonly role: Role;
  readonly default: ModelRef | undefined;
  readonly onSelect: (model: ModelInfo, saveDefault: boolean) => void;
  readonly onCancel: () => void;
};

export class ModelPicker extends Container implements Focusable {
  readonly capturesViewportInput = true;

  #tui: TUI;
  #models: readonly ModelInfo[];
  #onSelect: (model: ModelInfo, saveDefault: boolean) => void;
  #onCancel: () => void;
  #search: Input;
  #header = new Text("", 0, 0);
  #hint = new Text("", 0, 0);
  #listContainer = new Container();
  #list: SelectList | undefined;
  #filtered: readonly ModelInfo[] = [];
  #selectedKey: string;

  constructor(tui: TUI, options: ModelPickerOptions) {
    super();
    const currentKey = modelKey(options.current);
    if (!options.models.some((model) => modelKey(ref(model)) === currentKey))
      throw new Error(
        `current model ${modelName(options.current)} is not in the ${roleLabel(options.role)} model scope`,
      );
    this.#tui = tui;
    this.#models = options.models;
    this.#onSelect = options.onSelect;
    this.#onCancel = options.onCancel;
    this.#selectedKey = currentKey;
    this.#search = new Input({
      prompt: "  filter ",
      placeholder: "type to narrow",
      placeholderStyle: style.dim,
    });
    const saved =
      options.default === undefined
        ? style.dim("(unset)")
        : style.accent(modelName(options.default));
    this.#header.setText(
      `${style.muted("role")} ${style.accent(roleLabel(options.role))}  ${style.muted("current")} ${style.accent(modelName(options.current))}  ${style.muted("default")} ${saved}`,
    );
    this.#hint.setText(
      style.muted("enter switches · ctrl+s switches and saves default · esc closes"),
    );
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

  handleInput(data: string): void {
    if (matchesKey(data, "ctrl+s")) {
      const selected = this.#list?.getSelectedItem();
      if (selected !== null && selected !== undefined) this.#choose(selected.value, true);
      return;
    }
    const kb = getKeybindings();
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
    this.#search.handleInput(data);
    this.#refresh();
  }

  #choose(key: string, saveDefault: boolean): void {
    const model = this.#filtered.find((candidate) => modelKey(ref(candidate)) === key);
    if (model === undefined) throw new Error(`no model in the filtered scope for ${key}`);
    this.#onSelect(model, saveDefault);
  }

  #refresh(): void {
    const query = this.#search.getValue().trim();
    this.#filtered =
      query === "" ? this.#models : fuzzyFilter([...this.#models], query, searchText);
    const list = new SelectList(
      this.#filtered.map((model) => ({ value: modelKey(ref(model)), label: label(model) })),
      MAX_VISIBLE,
      selectTheme,
      LAYOUT,
    );
    const index = Math.max(
      this.#filtered.findIndex((model) => modelKey(ref(model)) === this.#selectedKey),
      0,
    );
    list.setSelectedIndex(index);
    list.onSelectionChange = (item) => {
      this.#selectedKey = item.value;
    };
    list.onSelect = (item) => this.#choose(item.value, false);
    list.onCancel = this.#onCancel;
    this.#list = list;
    const selected = this.#filtered[index];
    if (selected !== undefined) this.#selectedKey = modelKey(ref(selected));
    this.#listContainer.clear();
    this.#listContainer.addChild(
      this.#filtered.length === 0 ? new Text(style.dim("  no matching models"), 0, 0) : list,
    );
    this.#tui.requestRender();
  }
}
