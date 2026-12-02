// The configuration menus share role tabs, layout, focus, and bidirectional navigation.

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
import { ROLES, type Role, roleLabel } from "./models.ts";
import { style } from "./theme.ts";

export abstract class RolePicker extends Container implements Focusable {
  readonly capturesViewportInput = true;

  protected readonly tui: TUI;
  #role: Role;
  #header = new Text("", 0, 0);
  #list!: Component & Partial<Focusable>;

  constructor(tui: TUI, role: Role) {
    super();
    this.tui = tui;
    this.#role = role;
  }

  protected get role(): Role {
    return this.#role;
  }

  protected mount(list: Component & Partial<Focusable>, hint: string, current?: string): void {
    this.#list = list;
    this.addChild(new Spacer(1));
    if (current !== undefined) this.addChild(new Text(current, 0, 0));
    this.addChild(this.#header);
    this.addChild(list);
    this.addChild(new Spacer(1));
    this.addChild(new Text(style.muted(`tab/shift+tab role · ${hint} · esc closes`), 0, 0));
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
      const index = ROLES.indexOf(this.#role);
      this.#role = ROLES[(index + (backward ? -1 : 1) + ROLES.length) % ROLES.length];
      this.roleChanged();
      this.refresh();
    } else {
      this.input(data);
    }
  }

  protected input(data: string): void {
    this.#list.handleInput?.(data);
  }

  protected roleChanged(): void {}

  protected setDetail(detail: string): void {
    const tabs = ROLES.map((role) =>
      role === this.role ? style.accent(`[${roleLabel(role)}]`) : style.muted(roleLabel(role)),
    ).join("  ");
    this.#header.setText(`${style.muted("role")}  ${tabs}  ${style.muted("·")}  ${detail}`);
    this.tui.requestRender();
  }

  protected abstract refresh(): void;
}
