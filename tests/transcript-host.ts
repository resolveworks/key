import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { applyImmutable } from "@earendil-works/chord/delta";
import type { FauxProviderHandle } from "@earendil-works/pi-ai";
import {
  type ConversationId,
  type ConversationView,
  configure,
  Harness,
  ProviderDoc,
  type Tx,
} from "@earendil-works/pi-durable";
import { compile } from "@earendil-works/pi-schema";
import { expect, vi } from "vitest";
import type { Host } from "../src/host.ts";
import { type TranscriptDelta, TranscriptSnapshot } from "../src/transcript-wire.ts";
import { hostSetup, openHost } from "./harness.ts";

export function present<T>(value: T | null | undefined): T {
  assert(value !== undefined && value !== null, "expected a value");
  return value;
}

type SseEvent = { event?: string; data: string };

async function until<T>(
  next: (timeoutMs: number) => Promise<T | undefined>,
  accept: (frame: T) => boolean,
  timeoutMs: number,
): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const frame = await next(Math.max(0, deadline - performance.now()));
    if (frame === undefined) throw new Error("the stream ended before a frame matched");
    if (accept(frame)) return frame;
    if (performance.now() >= deadline) throw new Error("no frame matched before the timeout");
  }
}

export class Frames {
  #reader: ReadableStreamDefaultReader<Uint8Array>;
  #decoder = new TextDecoder();
  #buffer = "";

  constructor(body: ReadableStream<Uint8Array>) {
    this.#reader = body.getReader();
  }

  /** A deadline ends a quiet stream too: the read is raced, never sat in. */
  async next(timeoutMs = 2000): Promise<SseEvent | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
    });
    try {
      for (;;) {
        const end = this.#buffer.indexOf("\n\n");
        if (end !== -1) {
          const lines = this.#buffer.slice(0, end).split("\n");
          this.#buffer = this.#buffer.slice(end + 2);
          const event = lines.find((line) => line.startsWith("event: "))?.slice(7);
          const data = lines
            .filter((line) => line.startsWith("data: "))
            .map((line) => line.slice(6))
            .join("\n");
          return { ...(event === undefined ? {} : { event }), data };
        }
        const chunk = await Promise.race([this.#reader.read(), expired]);
        if (chunk === undefined) throw new Error("no frame arrived before the timeout");
        if (chunk.done) return undefined;
        this.#buffer += this.#decoder.decode(chunk.value, { stream: true });
      }
    } finally {
      clearTimeout(timer);
    }
  }

  until<T>(accept: (frame: T) => boolean, timeoutMs = 2000): Promise<T> {
    return until(
      async (remaining) => {
        const frame = await this.next(remaining);
        return frame === undefined ? undefined : (JSON.parse(frame.data) as T);
      },
      accept,
      timeoutMs,
    );
  }

  close(): Promise<void> {
    return this.#reader.cancel();
  }
}

export async function transcriptFrames(app: Host["app"], id: number): Promise<Frames> {
  const response = await app.request(`/api/conversations/${id}`);
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  return new Frames(present(response.body));
}

const contract = compile(TranscriptSnapshot);
type TranscriptEvent = { event: "snapshot" | "delta"; data: string };
type Revision = { frame: TranscriptEvent; snapshot: TranscriptSnapshot };

/** Reconstruct the host's wire independently of the terminal reader. */
export class TranscriptStream {
  #frames: Frames;
  #snapshot?: TranscriptSnapshot;

  constructor(frames: Frames) {
    this.#frames = frames;
  }

  async next(timeoutMs?: number): Promise<Revision | undefined> {
    const frame = await this.#frames.next(timeoutMs);
    if (frame === undefined) return;
    const { event, data } = frame;
    if (event === "snapshot") {
      this.#snapshot = JSON.parse(data) as TranscriptSnapshot;
    } else if (event === "delta") {
      const previous = present(this.#snapshot);
      const {
        ops,
        stats = previous.stats,
        contextTokens = previous.contextTokens,
      } = JSON.parse(data) as TranscriptDelta;
      expect(Array.isArray(ops)).toBe(true);
      expect(ops.some(([op]) => op === "r")).toBe(false);
      this.#snapshot = { view: applyImmutable(previous.view, ops), stats, contextTokens };
    } else {
      throw new Error(`unexpected transcript event: ${event}`);
    }
    expect(contract.errors(this.#snapshot)).toEqual([]);
    return { frame: { event, data }, snapshot: this.#snapshot };
  }

  until(accept: (snapshot: TranscriptSnapshot) => boolean, timeoutMs = 2000) {
    return until(async (remaining) => (await this.next(remaining))?.snapshot, accept, timeoutMs);
  }

  close(): Promise<void> {
    return this.#frames.close();
  }
}

type Capture = TranscriptEvent & { expected: object };

/** Compare every intermediate replica against Durable's full value. */
export class CaptureStream extends TranscriptStream {
  readonly events: Capture[] = [];

  async read(event: TranscriptEvent["event"], expected: object): Promise<Capture> {
    const { frame, snapshot } = present(await this.next());
    expect(frame.event).toBe(event);
    const captured = { ...frame, expected: JSON.parse(JSON.stringify(expected)) as object };
    expect(snapshot).toEqual(captured.expected);
    this.events.push(captured);
    return captured;
  }
}

const fixtureFile = new URL("./fixtures/transcript-v1/streams.json", import.meta.url);

export async function fixtures(scenarios: Record<string, Capture[]>): Promise<void> {
  if (process.env.KEY_REFRESH_TRANSCRIPT_FIXTURES === "1") {
    writeFileSync(fixtureFile, `${JSON.stringify(scenarios, null, 2)}\n`);
  } else {
    const saved = JSON.parse(readFileSync(fixtureFile, "utf8")) as typeof scenarios;
    expect(Object.keys(saved)).toEqual(Object.keys(scenarios));
    // The operation sequence is not contractual. Exercise the saved wire independently of today's.
    const state = ({ event, expected }: Capture) => ({ event, expected });
    for (const [name, events] of Object.entries(saved)) {
      const replay = events.map(({ event, data }) => `event: ${event}\ndata: ${data}\n\n`).join("");
      const capture = new CaptureStream(new Frames(present(new Response(replay).body)));
      expect(events.map(state)).toEqual(scenarios[name].map(state));
      for (const { event, expected } of events) await capture.read(event, expected);
    }
  }
}

/** Same Host and Durable watch as production, with deterministic commits in place of a scheduler. */
export async function transcriptHost(faux: FauxProviderHandle) {
  const open = vi.spyOn(Harness, "open");
  let host: Host;
  let harness: Harness;
  try {
    host = await openHost(hostSetup(faux));
    harness = await open.mock.results[0].value;
  } finally {
    open.mockRestore();
  }
  const commit = <T>(change: (tx: Tx) => T | Promise<T>) => harness.commit(change, context);
  const create = () =>
    commit(async (tx) => {
      const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });
      await configure(tx, id, {
        cwd: "/",
        model: { provider: "deepseek", modelId: "deepseek-flash" },
        thinkingLevel: "high",
      });
      (await tx.doc(ProviderDoc, id)).sessionId = `fixture-${id}`;
      return id;
    });
  const frames = (id: ConversationId) => transcriptFrames(host.app, id);
  const observe = async (id: ConversationId) => {
    let latest: ConversationView | undefined;
    const observation = await harness.observeConversation(
      id,
      {
        advance(call) {
          if (call.kind === "value") latest = call.value;
        },
        end() {},
      },
      context,
    );
    return { current: () => latest ?? observation.value, detach: () => observation.detach() };
  };
  return { host, commit, create, frames, observe };
}
