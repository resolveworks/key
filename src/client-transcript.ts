import { compile, type ValidationError } from "@earendil-works/pi-schema";
import jsonPatch, { type Operation } from "fast-json-patch";
import { TranscriptSnapshotV1 } from "./transcript-wire.ts";

const snapshot = compile(TranscriptSnapshotV1);
// Check the replica's required envelope without walking the entries and documents every tick.
const { properties } = TranscriptSnapshotV1 as typeof TranscriptSnapshotV1 & {
  properties: { view: { properties: Record<"entries" | "docs", { type: unknown }> } };
};
const { view } = properties;
const envelope = compile({
  ...TranscriptSnapshotV1,
  properties: {
    ...properties,
    view: {
      ...view,
      properties: {
        ...view.properties,
        entries: { type: view.properties.entries.type },
        docs: { type: view.properties.docs.type },
      },
    },
  },
});

const invalid = (errors: readonly ValidationError[]): Error =>
  new Error(errors.map(({ path, message }) => `${path || "/"} ${message}`).join("; "));

/** A single SSE connection's replica, before the terminal merges any history. */
export class TranscriptReplica {
  #frame: TranscriptSnapshotV1 | undefined;

  read(event: string | undefined, data: string): TranscriptSnapshotV1 {
    if (event === undefined || event === "message") {
      throw new Error("unsupported transcript stream: update the host to support json-patch-v1");
    }
    try {
      if (event === "snapshot") {
        const result = snapshot.validate(JSON.parse(data));
        if (!result.ok) throw invalid(result.errors);
        this.#frame = result.value;
      } else {
        if (event !== "patch") throw new Error(`unknown transcript event: ${event}`);
        if (this.#frame === undefined) throw new Error("received before a snapshot");
        const next = apply(this.#frame, JSON.parse(data));
        if (!envelope.check(next)) throw invalid(envelope.errors(next));
        this.#frame = next;
      }
      return this.#frame;
    } catch (error) {
      // A library error can include the entire transcript; only its first line belongs on screen.
      throw new Error(`transcript ${event} failed: ${String(error).split("\n", 1)[0]}`);
    }
  }
}

function apply(frame: TranscriptSnapshotV1, operations: Operation[]): TranscriptSnapshotV1 {
  if (!Array.isArray(operations)) throw new Error("expected an array of JSON Patch operations");
  let next = frame;
  for (const [index, operation] of operations.entries()) {
    switch (operation?.op) {
      case "add":
      case "remove":
      case "replace":
      case "copy":
        // Queued frames and Durable's merged view share these objects. Fork only the write path,
        // not sibling docs or entries, leaving the old replica intact even if a later op throws.
        if (typeof operation.path === "string" && operation.path.startsWith("/")) {
          next = fork(next, operation.path.split("/"), 1) as TranscriptSnapshotV1;
        }
        break;
      case "test":
        break;
      case "move":
        if (
          typeof operation.from === "string" &&
          typeof operation.path === "string" &&
          operation.path.startsWith(`${operation.from}/`)
        ) {
          throw new Error("a move cannot target a descendant of its source");
        }
        break;
      default:
        throw new Error(`invalid JSON Patch operation at index ${index}`);
    }
    // In a move, removing an array element can shift the destination path. Let the library
    // clone in this case; the host emits add/remove/replace rather than moves.
    next = jsonPatch.applyOperation(
      next,
      operation,
      true,
      operation.op !== "move",
      true,
      index,
    ).newDocument;
  }
  return next;
}

function fork(value: unknown, path: readonly string[], at: number): unknown {
  if (value === null || typeof value !== "object") return value;
  const key = jsonPatch.unescapePathComponent(path[at]);
  if (Array.isArray(value) && key !== "-") {
    // Reject indices the library would truncate to 32 bits and follow to a different object.
    if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) > value.length) {
      throw new Error(`invalid array index in JSON Patch path: ${key}`);
    }
  }
  const copy = (Array.isArray(value) ? value.slice() : { ...value }) as Record<string, unknown>;
  if (at + 1 < path.length && Object.hasOwn(copy, key)) {
    copy[key] = fork(copy[key], path, at + 1);
  }
  return copy;
}
