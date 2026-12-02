import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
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
import jsonPatch, { type Operation } from "fast-json-patch";
import { expect, vi } from "vitest";
import type { Host } from "../src/host.ts";
import { TranscriptSnapshotV1 } from "../src/transcript-wire.ts";
import { hostSetup, openHost } from "./harness.ts";

export const patchQuery = "?stream=json-patch-v1";

export function present<T>(value: T | null | undefined): T {
  assert(value !== undefined && value !== null, "expected a value");
  return value;
}

export type SseEvent = { event?: string; data: string };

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

  async until<T>(accept: (frame: T) => boolean, timeoutMs = 2000): Promise<T> {
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      const frame = await this.next(Math.max(0, deadline - performance.now()));
      if (frame === undefined) throw new Error("the stream ended before a frame matched");
      const parsed = JSON.parse(frame.data) as T;
      if (accept(parsed)) return parsed;
      if (performance.now() >= deadline) throw new Error("no frame matched before the timeout");
    }
  }

  close(): Promise<void> {
    return this.#reader.cancel();
  }
}

const contract = compile(TranscriptSnapshotV1);
type Capture = SseEvent & { expected: object };

/** Validate every intermediate replica, against Durable's full value rather than the patch that made it. */
export class CaptureStream {
  #wire: unknown;
  readonly events: Capture[] = [];
  readonly frames: Frames;

  constructor(frames: Frames) {
    this.frames = frames;
  }

  async read(event: "snapshot" | "patch", expected: object): Promise<Capture> {
    const frame = await this.frames.next();
    if (frame === undefined) throw new Error("the transcript ended");
    expect(frame.event).toBe(event);
    const data: unknown = JSON.parse(frame.data);
    if (event === "snapshot") this.#wire = data;
    else {
      expect(data).not.toEqual([]);
      this.#wire = jsonPatch.applyPatch(this.#wire, data as Operation[], true).newDocument;
    }
    expect(contract.errors(this.#wire)).toEqual([]);
    const captured = { ...frame, expected: JSON.parse(JSON.stringify(expected)) as object };
    expect(this.#wire).toEqual(captured.expected);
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
    for (const [name, events] of Object.entries(saved)) {
      const replay = events
        .map(
          ({ event, data }) => `${event === undefined ? "" : `event: ${event}\n`}data: ${data}\n\n`,
        )
        .join("");
      const frames = new Frames(present(new Response(replay).body));
      const capture = new CaptureStream(frames);
      expect(events.map(({ expected }) => expected)).toEqual(
        scenarios[name].map(({ expected }) => expected),
      );
      for (const [index, saved] of events.entries()) {
        const event = scenarios[name][index].event;
        if (event !== "snapshot" && event !== "patch")
          throw new Error("expected a transcript event");
        await capture.read(event, saved.expected);
      }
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
  const frames = async (id: ConversationId, format = patchQuery) => {
    const response = await host.app.request(`/api/conversations/${id}${format}`);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    return new Frames(present(response.body));
  };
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
