import type { ConversationView } from "@earendil-works/pi-durable";
import jsonPatch, { type Operation } from "fast-json-patch";

/** Durable keeps entries and documents structurally shared across revisions. */
export function transcriptPatch(previous: ConversationView, view: ConversationView): Operation[] {
  const ops: Operation[] = [];
  if (previous.entries !== view.entries)
    ops.push({ op: "replace", path: "/view/entries", value: view.entries });
  if (previous.before !== view.before) {
    const path = "/view/before";
    ops.push(
      view.before === undefined
        ? { op: "remove", path }
        : { op: previous.before === undefined ? "add" : "replace", path, value: view.before },
    );
  }
  if (previous.docs === view.docs) return ops;
  for (const kind of Object.keys(previous.docs)) {
    if (!Object.hasOwn(view.docs, kind))
      ops.push({ op: "remove", path: `/view/docs/${jsonPatch.escapePathComponent(kind)}` });
  }
  for (const [kind, doc] of Object.entries(view.docs)) {
    const old = previous.docs[kind];
    if (old === doc) continue;
    const path = `/view/docs/${jsonPatch.escapePathComponent(kind)}`;
    if (!Object.hasOwn(previous.docs, kind)) {
      ops.push({ op: "add", path, value: doc });
      continue;
    }
    // Durable documents are strict JSON: absent fields never have an undefined value.
    const changes = jsonPatch.compare(old, doc);
    // The terminal keeps the library's prototype guard on. Such JSON keys can ride in values.
    if (changes.some(({ path }) => /\/(?:__proto__|constructor\/prototype)(?:\/|$)/.test(path)))
      ops.push({ op: "replace", path, value: doc });
    else for (const op of changes) ops.push({ ...op, path: path + op.path });
  }
  return ops;
}
