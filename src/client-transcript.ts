import { applyImmutable } from "@earendil-works/chord/delta";
import { compile, type ValidationError } from "@earendil-works/pi-schema";
import { TranscriptDelta, TranscriptSnapshot, TranscriptViewEnvelope } from "./transcript-wire.ts";

const snapshot = compile(TranscriptSnapshot);
const delta = compile(TranscriptDelta);
const envelope = compile(TranscriptViewEnvelope);

const invalid = (errors: readonly ValidationError[]): Error =>
  new Error(errors.map(({ path, message }) => `${path || "/"} ${message}`).join("; "));

/** A single SSE connection's replica, before the terminal merges any history. */
export class TranscriptReplica {
  #frame: TranscriptSnapshot | undefined;

  read(event: string | undefined, data: string): TranscriptSnapshot {
    try {
      const payload: unknown = JSON.parse(data);
      if (event === "snapshot") {
        if (!snapshot.check(payload)) throw invalid(snapshot.errors(payload));
        this.#frame = payload;
      } else {
        if (event !== "delta") throw new Error("expected a snapshot or delta");
        const previous = this.#frame;
        if (previous === undefined) throw new Error("received before a snapshot");
        if (!delta.check(payload)) throw invalid(delta.errors(payload));
        const { ops, stats = previous.stats, contextTokens = previous.contextTokens } = payload;
        if (ops.some((op) => op?.[0] === "r")) throw new Error("root replacement needs a snapshot");
        const view = applyImmutable(previous.view, ops);
        if (!envelope.check(view)) throw invalid(envelope.errors(view));
        this.#frame = { view, stats, contextTokens };
      }
      return this.#frame;
    } catch (error) {
      // Report the reason, not the payload a library error may include below it.
      throw new Error(`transcript ${event} failed: ${String(error).split("\n", 1)[0]}`);
    }
  }
}
