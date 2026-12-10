// A model's supported levels, and the independent defaults for each conversation role.

import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
  Container,
  type SelectItem,
  SelectList,
  Spacer,
  Text,
  type TUI,
} from "@earendil-works/pi-tui";
import { type ModelInfo, modelName, modelRef, ROLES, type Role, roleLabel } from "./models.ts";
import { TabPicker } from "./role-picker.ts";
import { selectTheme, style } from "./theme.ts";
import { DEFAULT_THINKING_LEVEL, THINKING_LEVELS, type ThinkingDefaults } from "./thinking.ts";

const LAYOUT = { minPrimaryColumnWidth: 12, maxPrimaryColumnWidth: 32 };

const descriptions: Record<ModelThinkingLevel, string> = {
  off: "no reasoning",
  minimal: "very brief reasoning (~1k tokens)",
  low: "light reasoning (~2k tokens)",
  medium: "moderate reasoning (~8k tokens)",
  high: "deep reasoning (~16k tokens)",
  xhigh: "extra-high reasoning (~32k tokens)",
  max: "maximum reasoning",
};

const levelItem = (level: ModelThinkingLevel): SelectItem => ({
  value: level,
  label: level,
  description: descriptions[level],
});

export class ThinkingLevelPicker extends Container {
  readonly capturesViewportInput = true;
  #list: SelectList;

  constructor(
    model: ModelInfo,
    level: ModelThinkingLevel | undefined,
    useDefault: boolean,
    onSelect: (level: ModelThinkingLevel | undefined) => void,
    onCancel: () => void,
  ) {
    super();
    const items = model.thinkingLevels.map(levelItem);
    if (useDefault) {
      items.unshift({
        value: "default",
        label: "default",
        description: `host default (${model.thinkingLevel})`,
      });
    }
    this.#list = new SelectList(items, items.length, selectTheme, LAYOUT);
    const selected = items.findIndex(({ value }) => value === (level ?? "default"));
    this.#list.setSelectedIndex(Math.max(0, selected));
    this.#list.onSelect = ({ value }) =>
      onSelect(model.thinkingLevels.find((level) => level === value));
    this.#list.onCancel = onCancel;
    this.addChild(new Spacer(1));
    const title = `${style.muted("thinking")} ${style.accent(modelName(modelRef(model)))}`;
    this.addChild(new Text(title, 0, 0));
    this.addChild(this.#list);
    this.addChild(new Text(style.muted("enter chooses · esc closes"), 0, 0));
  }

  handleInput(data: string): void {
    this.#list.handleInput(data);
  }
}

export class ThinkingPicker extends TabPicker<Role> {
  #defaults: ThinkingDefaults;
  #list = new SelectList(
    THINKING_LEVELS.map(levelItem),
    THINKING_LEVELS.length,
    selectTheme,
    LAYOUT,
  );

  constructor(
    tui: TUI,
    defaults: ThinkingDefaults,
    role: Role,
    onSelect: (role: Role, level: ModelThinkingLevel) => void,
    onCancel: () => void,
  ) {
    super(tui, role, ROLES, roleLabel, "role");
    this.#defaults = defaults;
    this.#list.onSelect = (item) => {
      const level = THINKING_LEVELS.find((candidate) => candidate === item.value);
      if (level !== undefined) onSelect(this.tab, level);
    };
    this.#list.onCancel = onCancel;
    this.mount(this.#list, "enter saves default");
    this.refresh();
  }

  /** A completed save updates its role without moving the user's tab. */
  setDefault(role: Role, level: ModelThinkingLevel): void {
    this.#defaults = { ...this.#defaults, [role]: level };
    this.refresh();
  }

  protected refresh(): void {
    const level = this.#defaults[this.tab] ?? DEFAULT_THINKING_LEVEL;
    this.setDetail(`${style.muted("default")} ${style.accent(level)}`);
    this.#list.setSelectedIndex(THINKING_LEVELS.indexOf(level));
  }
}
