// The configuration menus share tab layout, focus, and bidirectional navigation.

import {
  type Component,
  Container,
  type Focusable,
  getKeybindings,
  matchesKey,
  Spacer,
  Text,
  type TUI,
} from "@earendil-works/pi-tui";
import { style } from "./theme.ts";

export abstract class TabPicker<T extends string> extends Container implements Focusable {
  readonly capturesViewportInput = true;

  protected readonly tui: TUI;
  #tab: T;
  #keys: readonly T[];
  #label: (key: T) => string;
  #name: string;
  #header = new Text("", 0, 0);
  #list!: Component & Partial<Focusable>;

  constructor(tui: TUI, tab: T, keys: readonly T[], label: (key: T) => string, name: string) {
    super();
    this.tui = tui;
    this.#tab = tab;
    this.#keys = keys;
    this.#label = label;
    this.#name = name;
  }

  protected get tab(): T {
    return this.#tab;
  }

  protected mount(list: Component & Partial<Focusable>, hint: string, current?: string): void {
    this.#list = list;
    this.addChild(new Spacer(1));
    if (current !== undefined) this.addChild(new Text(current, 0, 0));
    this.addChild(this.#header);
    this.addChild(list);
    this.addChild(new Spacer(1));
    this.addChild(
      new Text(style.muted(`tab/shift+tab ${this.#name} · ${hint} · esc closes`), 0, 0),
    );
  }

  get focused(): boolean {
    return this.#list.focused ?? false;
  }

  set focused(value: boolean) {
    this.#list.focused = value;
  }

  handleInput(data: string): void {
    const backward = matchesKey(data, "shift+tab");
    if (backward || getKeybindings().matches(data, "tui.input.tab")) {
      const index = this.#keys.indexOf(this.#tab);
      const count = this.#keys.length;
      this.#tab = this.#keys[(index + (backward ? -1 : 1) + count) % count];
      this.tabChanged();
      this.refresh();
    } else {
      this.input(data);
    }
  }

  protected input(data: string): void {
    this.#list.handleInput?.(data);
  }

  protected tabChanged(): void {}

  protected setDetail(detail: string): void {
    const tabs = this.#keys
      .map((tab) => {
        const label = this.#label(tab);
        return tab === this.#tab ? style.accent(`[${label}]`) : style.muted(label);
      })
      .join("  ");
    this.#header.setText(`${style.muted(this.#name)}  ${tabs}  ${style.muted("·")}  ${detail}`);
    this.tui.requestRender();
  }

  protected abstract refresh(): void;
}
