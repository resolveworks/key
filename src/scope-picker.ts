// The scope picker: one catalog, four target tabs, every scope edited as a draft until saved.

import type { ModelRef } from "@earendil-works/pi-durable";
import {
  Container,
  type Focusable,
  fuzzyFilter,
  getKeybindings,
  Input,
  Key,
  matchesKey,
  SelectList,
  Spacer,
  Text,
  type TUI,
} from "@earendil-works/pi-tui";
import { type ModelInfo, modelKey, modelName, type Role } from "./models.ts";
import { LAYOUT, selectTheme, style } from "./theme.ts";

export type ScopeTargetId = "current" | Role;

export type ScopeSelection = {
  readonly scope: readonly ModelRef[];
  readonly default?: ModelRef;
};

export type ScopeTarget = ScopeSelection & {
  readonly id: ScopeTargetId;
  readonly label: string;
  readonly current?: ModelRef;
};

type Draft = {
  scope: ModelRef[];
  default?: ModelRef;
};

type Row = {
  readonly ref: ModelRef;
  readonly model: ModelInfo | undefined;
};

const MAX_VISIBLE = 12;

const refOf = (model: ModelInfo): ModelRef => ({ provider: model.provider, modelId: model.id });

const clone = (selection: ScopeSelection): Draft => ({
  scope: selection.scope.map((ref) => ({ ...ref })),
  ...(selection.default === undefined ? {} : { default: { ...selection.default } }),
});

const sameSelection = (a: ScopeSelection, b: ScopeSelection): boolean =>
  a.scope.length === b.scope.length &&
  a.scope.every((ref, index) => modelKey(ref) === modelKey(b.scope[index])) &&
  (a.default === undefined
    ? b.default === undefined
    : b.default !== undefined && modelKey(a.default) === modelKey(b.default));

const modelLabel = (model: ModelInfo): string => {
  const name = model.name === "" || model.name === model.id ? "" : ` (${model.name})`;
  return `${model.id}${name} [${model.provider}]`;
};

const searchText = (row: Row): string =>
  row.model === undefined
    ? modelName(row.ref)
    : `${row.model.provider} ${row.model.provider}/${row.model.id} ${row.model.id}${row.model.name === "" ? "" : ` ${row.model.name}`}`;

export class ScopePicker extends Container implements Focusable {
  readonly capturesViewportInput = true;

  #tui: TUI;
  #models: readonly ModelInfo[];
  #targets: readonly ScopeTarget[];
  #index: number;
  #drafts = new Map<ScopeTargetId, Draft>();
  #saved = new Map<ScopeTargetId, Draft>();
  #onSave: (target: ScopeTargetId, selection: ScopeSelection) => void;
  #onCancel: () => void;
  #header = new Text("", 0, 0);
  #hint = new Text("", 0, 0);
  #search = new Input({
    prompt: "  filter ",
    placeholder: "type to narrow",
    placeholderStyle: style.dim,
  });
  #listContainer = new Container();
  #list: SelectList | undefined;
  #rows: readonly Row[] = [];
  #selectedKey: string | undefined;

  constructor(
    tui: TUI,
    models: readonly ModelInfo[],
    targets: readonly ScopeTarget[],
    initial: ScopeTargetId,
    onSave: (target: ScopeTargetId, selection: ScopeSelection) => void,
    onCancel: () => void,
  ) {
    super();
    const index = targets.findIndex((target) => target.id === initial);
    if (index < 0) throw new Error(`no scope target ${initial}`);
    this.#tui = tui;
    this.#models = models;
    this.#targets = targets;
    this.#index = index;
    this.#onSave = onSave;
    this.#onCancel = onCancel;
    for (const target of targets) {
      this.#drafts.set(target.id, clone(target));
      this.#saved.set(target.id, clone(target));
    }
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

  /** Reflect a selection the host accepted, including one it normalized. */
  setSaved(target: ScopeTargetId, selection: ScopeSelection): void {
    this.#targetFor(target);
    const draft = clone(selection);
    this.#drafts.set(target, draft);
    this.#saved.set(target, clone(draft));
    this.#refresh();
  }

  handleInput(data: string): void {
    const kb = getKeybindings();
    if (matchesKey(data, Key.ctrl("s"))) {
      this.#save();
      return;
    }
    if (matchesKey(data, Key.ctrl("d"))) {
      this.#selectDefault();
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
    if (kb.matches(data, "tui.input.tab")) {
      this.#index = (this.#index + 1) % this.#targets.length;
      this.#refresh();
      return;
    }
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
    const previous = this.#search.getValue();
    this.#search.handleInput(data);
    if (this.#search.getValue() === previous) return;
    this.#selectedKey = undefined;
    this.#refresh();
  }

  #targetFor(id: ScopeTargetId): ScopeTarget {
    const target = this.#targets.find((candidate) => candidate.id === id);
    if (target === undefined) throw new Error(`no scope target ${id}`);
    return target;
  }

  get #target(): ScopeTarget {
    const target = this.#targets[this.#index];
    if (target === undefined) throw new Error("no scope target");
    return target;
  }

  get #draft(): Draft {
    return this.#draftFor(this.#target.id);
  }

  #draftFor(id: ScopeTargetId): Draft {
    const draft = this.#drafts.get(id);
    if (draft === undefined) throw new Error(`no scope target ${id}`);
    return draft;
  }

  #savedFor(id: ScopeTargetId): Draft {
    const saved = this.#saved.get(id);
    if (saved === undefined) throw new Error(`no scope target ${id}`);
    return saved;
  }

  #selection(draft: Draft): ScopeSelection {
    return {
      scope: draft.scope.map((ref) => ({ ...ref })),
      ...(draft.default === undefined ? {} : { default: { ...draft.default } }),
    };
  }

  #save(): void {
    this.#onSave(this.#target.id, this.#selection(this.#draft));
  }

  #selectDefault(): void {
    if (this.#target.id === "current") return;
    const row = this.#selectedRow();
    if (row === undefined) return;
    const draft = this.#draft;
    draft.default = { ...row.ref };
    const key = modelKey(row.ref);
    if (!draft.scope.some((ref) => modelKey(ref) === key)) draft.scope.push({ ...row.ref });
    this.#refresh();
  }

  #toggleMember(): void {
    const row = this.#selectedRow();
    if (row === undefined) return;
    const draft = this.#draft;
    const key = modelKey(row.ref);
    const index = draft.scope.findIndex((ref) => modelKey(ref) === key);
    if (index < 0) draft.scope.push({ ...row.ref });
    else draft.scope.splice(index, 1);
    this.#refresh();
  }

  #toggleProvider(): void {
    const row = this.#selectedRow();
    if (row?.model === undefined) return;
    const provider = row.model.provider;
    const providerModels = this.#models.filter((model) => model.provider === provider);
    const draft = this.#draft;
    const present = new Set(draft.scope.map(modelKey));
    const keys = providerModels.map((model) => modelKey(refOf(model)));
    if (keys.every((key) => present.has(key))) {
      const removed = new Set(keys);
      draft.scope = draft.scope.filter((ref) => !removed.has(modelKey(ref)));
    } else {
      for (const model of providerModels) {
        const ref = refOf(model);
        const key = modelKey(ref);
        if (present.has(key)) continue;
        present.add(key);
        draft.scope.push(ref);
      }
    }
    this.#refresh();
  }

  #enableAll(): void {
    const draft = this.#draft;
    const present = new Set(draft.scope.map(modelKey));
    for (const model of this.#models) {
      const ref = refOf(model);
      const key = modelKey(ref);
      if (present.has(key)) continue;
      present.add(key);
      draft.scope.push(ref);
    }
    this.#refresh();
  }

  #clear(): void {
    this.#draft.scope = [];
    this.#refresh();
  }

  #move(delta: -1 | 1): void {
    const row = this.#selectedRow();
    if (row === undefined) return;
    const draft = this.#draft;
    const key = modelKey(row.ref);
    const index = draft.scope.findIndex((ref) => modelKey(ref) === key);
    if (index < 0) return;
    const next = index + delta;
    if (next < 0 || next >= draft.scope.length) return;
    [draft.scope[index], draft.scope[next]] = [draft.scope[next], draft.scope[index]];
    this.#selectedKey = key;
    this.#refresh();
  }

  #selectedRow(): Row | undefined {
    const key = this.#list?.getSelectedItem()?.value;
    return key === undefined ? undefined : this.#rows.find((row) => modelKey(row.ref) === key);
  }

  #rowsFor(draft: Draft, target: ScopeTarget): readonly Row[] {
    const rows: Row[] = [];
    const seen = new Set<string>();
    const byKey = new Map(this.#models.map((model) => [modelKey(refOf(model)), model] as const));
    const push = (ref: ModelRef): void => {
      const key = modelKey(ref);
      if (seen.has(key)) return;
      seen.add(key);
      rows.push({ ref: { ...ref }, model: byKey.get(key) });
    };
    for (const ref of draft.scope) push(ref);
    for (const model of this.#models) push(refOf(model));
    if (target.current !== undefined) push(target.current);
    if (draft.default !== undefined) push(draft.default);
    return rows;
  }

  #rowLabel(row: Row, draft: Draft, target: ScopeTarget): string {
    const key = modelKey(row.ref);
    const marks = [
      draft.default !== undefined && modelKey(draft.default) === key ? "default" : undefined,
      target.current !== undefined && modelKey(target.current) === key ? "current" : undefined,
      row.model === undefined ? "unavailable" : undefined,
    ].filter((mark) => mark !== undefined);
    const member = draft.scope.some((ref) => modelKey(ref) === key) ? "[x]" : "[ ]";
    const label = row.model === undefined ? modelName(row.ref) : modelLabel(row.model);
    return `${member} ${label}${marks.length === 0 ? "" : ` (${marks.join(", ")})`}`;
  }

  #headerText(target: ScopeTarget, draft: Draft): string {
    const tabs = this.#targets
      .map((candidate) =>
        candidate.id === target.id
          ? style.accent(`[${candidate.label}]`)
          : style.muted(candidate.label),
      )
      .join("  ");
    const detail =
      target.id === "current"
        ? `current ${target.current === undefined ? "(none)" : modelName(target.current)}`
        : `default ${draft.default === undefined ? "(unset)" : modelName(draft.default)}`;
    const dirty = sameSelection(draft, this.#savedFor(target.id)) ? "" : " · unsaved";
    return `${style.muted("scope")}  ${tabs}  ${style.muted("·")}  ${style.accent(detail)}  ${style.muted(`${draft.scope.length} scoped${dirty}`)}`;
  }

  #hintText(target: ScopeTarget): string {
    const keys = [
      "tab target",
      "enter toggle",
      target.id === "current" ? undefined : "ctrl+d default",
      "ctrl+p provider",
      "ctrl+a all",
      "ctrl+x clear",
      "alt+up/down reorder",
      "ctrl+s save",
      "esc cancel",
    ].filter((key) => key !== undefined);
    return style.muted(keys.join(" · "));
  }

  #refresh(): void {
    const target = this.#target;
    const draft = this.#draft;
    const rows = this.#rowsFor(draft, target);
    this.#rows = rows;
    const query = this.#search.getValue().trim();
    const filtered = query === "" ? rows : fuzzyFilter([...rows], query, (row) => searchText(row));
    const list = new SelectList(
      filtered.map((row) => ({
        value: modelKey(row.ref),
        label: this.#rowLabel(row, draft, target),
      })),
      MAX_VISIBLE,
      selectTheme,
      LAYOUT,
    );
    const index = Math.max(
      filtered.findIndex((row) => modelKey(row.ref) === this.#selectedKey),
      0,
    );
    list.setSelectedIndex(index);
    list.onSelectionChange = (entry) => {
      this.#selectedKey = entry.value;
    };
    list.onSelect = () => this.#toggleMember();
    list.onCancel = this.#onCancel;
    this.#list = list;
    const selected = filtered[index];
    this.#selectedKey = selected === undefined ? undefined : modelKey(selected.ref);
    this.#listContainer.clear();
    this.#listContainer.addChild(
      filtered.length === 0
        ? new Text(
            style.dim(`  ${query === "" ? "no models available" : "no matching models"}`),
            0,
            0,
          )
        : list,
    );
    this.#header.setText(this.#headerText(target, draft));
    this.#hint.setText(this.#hintText(target));
    this.#tui.requestRender();
  }
}
