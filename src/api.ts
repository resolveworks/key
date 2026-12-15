// hono routes over the host: schema-checked bodies, SSE for the two streams.

import { isBase, type Op } from "@earendil-works/chord/delta";
import type { AgentState, ConversationView, EntryId } from "@earendil-works/pi-durable";
import {
  arr,
  bool,
  compile,
  num,
  obj,
  oneOf,
  opt,
  type ParseResult,
  str,
} from "@earendil-works/pi-schema";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { validator } from "hono/validator";
import type { Stats } from "./footer.ts";
import type { Host, Summary } from "./host.ts";
import { MODEL_TARGETS, ROLES } from "./models.ts";
import { THINKING_LEVELS } from "./thinking.ts";
import type { TranscriptDelta } from "./transcript-wire.ts";

/** A prompt: at least one character that is not whitespace. */
const Prompt = str({ pattern: "\\S" });

const ModelRefInput = obj({ provider: str({ minLength: 1 }), modelId: str({ minLength: 1 }) });

const ThinkingLevelInput = oneOf(THINKING_LEVELS);

const ConversationInput = compile(
  obj({
    prompt: Prompt,
    cwd: str({ minLength: 1 }),
    model: opt(ModelRefInput),
    thinkingLevel: opt(ThinkingLevelInput),
  }),
);

const MessageInput = compile(obj({ prompt: Prompt }));

const ForkInput = compile(obj({ at: opt(num()) }));

const CompleteInput = compile(obj({ cwd: str({ minLength: 1 }), text: str(), force: opt(bool()) }));

const RoleInput = oneOf(ROLES);

const ModelTargetInput = oneOf(MODEL_TARGETS);

const ModelRefsInput = arr(ModelRefInput, { uniqueItems: true });

const ModelScopeInput = compile(
  obj({
    target: ModelTargetInput,
    add: ModelRefsInput,
    remove: ModelRefsInput,
    order: ModelRefsInput,
  }),
);

const ModelDefaultInput = compile(
  obj({
    target: ModelTargetInput,
    provider: str({ minLength: 1 }),
    modelId: str({ minLength: 1 }),
  }),
);

const ConversationModelInput = compile(ModelRefInput);

const CycleInput = compile(obj({ direction: oneOf(["forward", "backward"]) }));

const ThinkingInput = compile(obj({ role: RoleInput, level: ThinkingLevelInput }));

const ConversationThinkingInput = compile(obj({ model: ModelRefInput, level: ThinkingLevelInput }));

const LoginInput = compile(
  obj({ provider: str({ minLength: 1 }), type: oneOf(["api_key", "oauth"]) }),
);

const LoginAnswerInput = compile(obj({ id: num(), value: str() }));

// Only the query coerces: its numbers and enum arrive as text.
const EntriesQuery = compile(
  obj({
    minEntryId: opt(num()),
    maxEntryId: opt(num()),
    order: opt(oneOf(["ascending", "descending"])),
    limit: num(),
  }),
  { coerce: true },
);

const index = `key host

  GET  /api/conversations              transcripts, then changes (SSE)
  POST /api/conversations              {prompt, cwd, model?, thinkingLevel?}: create and start a conversation
                                        thinkingLevel requires model; returns {conversation, model, thinkingLevel}
  GET  /api/conversations/:id          one transcript window, then Chord deltas (SSE)
  GET  /api/conversations/:id/entries  page entries behind or between the windows
  POST /api/complete                   {cwd, text, force}: the host's completion of one prompt line
  POST /api/conversations/:id/messages  {prompt}: reply and acknowledge the previous result, or steer a running conversation
  POST /api/conversations/:id/dequeue   {messages}: take back queued messages without interrupting
  POST /api/conversations/:id/ack       acknowledge results through this point
  POST /api/conversations/:id/abort     interrupt current work without acknowledging results
  POST /api/conversations/:id/fork      {at?}: fork a conversation after that entry, or empty without one
  GET  /api/models                     the available catalog (with thinkingLevels) and effective selections
  POST /api/models/scope               {target, add, remove, order}: edit one target's shortlist
                                        add appends available models; remove forgets named choices
                                        order reorders named members in place; [] leaves their order alone
  POST /api/models/default             {target, provider, modelId}: point one target's default
  GET  /api/conversations/:id/models   a conversation's role and model
  POST /api/conversations/:id/model    {provider, modelId}: switch its model
  POST /api/conversations/:id/model/cycle {direction}: step through its target's shortlist
  POST /api/conversations/:id/thinking {model: {provider, modelId}, level}: set thinking on the current model
  GET  /api/thinking                   each role's thinking default
  POST /api/thinking                   {role, level}: set one
  GET  /api/providers                  providers and their auth methods
  POST /api/login                      {provider, type}: run a provider login
  GET  /api/login                      the login's prompts and notices (SSE)
  POST /api/login/respond              {id, value}: answer the waiting prompt
  POST /api/login/abort                cancel the login
`;

/** A request value its schema refused: the answer is the paths it failed on. */
function accept<T>(result: ParseResult<T>): T {
  if (result.ok) return result.value;
  throw new Error(result.errors.map(({ path, message }) => `${path} ${message}`).join("; "));
}

/** Chained so its type carries every route to the client. */
export function api(host: Host) {
  return (
    new Hono()
      .get("/", (c) => c.text(index))
      .get("/api/conversations", (c) =>
        streamSSE(c, async (stream) => {
          const send = (summaries: readonly Summary[]) =>
            stream.writeSSE({ data: JSON.stringify(summaries) });
          await send(host.summaries);
          const stop = host.onSummaries((summaries) => void send(summaries));
          stream.onAbort(() => stop());
          while (!stream.aborted) await stream.sleep(1000); // keepalive, and the exit on disconnect
        }),
      )
      .post(
        "/api/conversations",
        validator("json", (body) => accept(ConversationInput.validate(body))),
        async (c) => {
          const created = await host.createConversation(c.req.valid("json"));
          c.header("Location", `/api/conversations/${created.conversation}`);
          return c.json(created, 201);
        },
      )
      .get(
        "/api/conversations/:id/entries",
        validator("query", (query) => accept(EntriesQuery.parse(query))),
        async (c) => {
          const { limit, minEntryId, maxEntryId, order } = c.req.valid("query");
          return c.json(
            await host.entries(
              Number(c.req.param("id")),
              {
                minEntryId: minEntryId as EntryId,
                maxEntryId: maxEntryId as EntryId,
                order,
              },
              limit,
            ),
          );
        },
      )
      .get("/api/conversations/:id", async (c) => {
        const id = Number(c.req.param("id"));
        const watch = await host.watch(id);
        if (watch === undefined) return c.text("no such conversation", 404);
        return streamSSE(c, async (stream) => {
          stream.onAbort(() => void watch.stop());
          let ended = false;
          const closed = watch.closed.then(() => {
            ended = true;
          });
          let sent: { key: string; stats: Stats; tail?: EntryId; tokens: number } | undefined;
          const send = async (view: ConversationView, ops?: readonly Op[]) => {
            const snapshot = ops === undefined || isBase(ops);
            const previous = snapshot ? undefined : sent;
            const agent = view.docs["pi.agent"] as AgentState | undefined;
            const key = JSON.stringify([agent?.cwd, agent?.model]);
            const cached = previous?.key === key ? previous.stats : undefined;
            const stats = cached ?? (await host.stats(view));
            if (ended) return;
            // Edits, compactions and resets append entries. Live progress doesn't.
            const tail = view.entries.at(-1)?.id;
            const contextTokens =
              tail === undefined
                ? 0
                : previous?.tail === tail
                  ? previous.tokens
                  : await host.contextTokens(id, tail);
            if (ended) return;
            if (snapshot) {
              await stream.writeSSE({
                event: "snapshot",
                data: JSON.stringify({ view, stats, contextTokens }),
              });
            } else {
              const delta: TranscriptDelta = {
                ops,
                stats: cached === undefined ? stats : undefined,
                contextTokens: contextTokens === previous?.tokens ? undefined : contextTokens,
              };
              if (
                ops.length === 0 &&
                delta.stats === undefined &&
                delta.contextTokens === undefined
              )
                return;
              await stream.writeSSE({ event: "delta", data: JSON.stringify(delta) });
            }
            sent = { key, stats, tail, tokens: contextTokens };
          };
          try {
            await Promise.race([send(watch.value), closed]);
            if (ended || stream.aborted) return;
            watch.start(async (call) => {
              if (call.kind === "value") await send(call.value, call.ops);
            });
            await closed;
          } finally {
            await watch.stop();
          }
        });
      })
      .post(
        "/api/conversations/:id/messages",
        validator("json", (body) => accept(MessageInput.validate(body))),
        async (c) => {
          const { prompt } = c.req.valid("json");
          await host.continue(Number(c.req.param("id")), prompt);
          return c.body(null, 202);
        },
      )
      .post("/api/conversations/:id/dequeue", async (c) =>
        c.json({ messages: await host.dequeue(Number(c.req.param("id"))) }),
      )
      .post("/api/conversations/:id/ack", async (c) => {
        await host.acknowledge(Number(c.req.param("id")));
        return c.body(null, 202);
      })
      .post("/api/conversations/:id/abort", async (c) => {
        await host.interrupt(Number(c.req.param("id")));
        return c.body(null, 202);
      })
      .post(
        "/api/conversations/:id/fork",
        validator("json", (body) => accept(ForkInput.validate(body))),
        async (c) => {
          const { at } = c.req.valid("json");
          const conversation = await host.fork(
            Number(c.req.param("id")),
            at as EntryId | undefined,
          );
          return c.json({ conversation }, 202);
        },
      )
      .get("/api/conversations/:id/models", async (c) =>
        c.json(await host.conversationModels(Number(c.req.param("id")))),
      )
      .post(
        "/api/conversations/:id/model",
        validator("json", (body) => accept(ConversationModelInput.validate(body))),
        async (c) =>
          c.json(await host.setConversationModel(Number(c.req.param("id")), c.req.valid("json"))),
      )
      .post(
        "/api/conversations/:id/model/cycle",
        validator("json", (body) => accept(CycleInput.validate(body))),
        async (c) => {
          const { direction } = c.req.valid("json");
          return c.json(await host.cycleConversationModel(Number(c.req.param("id")), direction));
        },
      )
      .post(
        "/api/conversations/:id/thinking",
        validator("json", (body) => accept(ConversationThinkingInput.validate(body))),
        async (c) => {
          const { model, level } = c.req.valid("json");
          await host.setConversationThinking(Number(c.req.param("id")), model, level);
          return c.body(null, 202);
        },
      )
      .get("/api/models", async (c) => c.json(await host.modelSettings()))
      .post(
        "/api/models/scope",
        validator("json", (body) => accept(ModelScopeInput.validate(body))),
        async (c) => {
          const { target, ...edit } = c.req.valid("json");
          await host.editModelScope(target, edit);
          return c.body(null, 202);
        },
      )
      .post(
        "/api/models/default",
        validator("json", (body) => accept(ModelDefaultInput.validate(body))),
        async (c) => {
          const { target, provider, modelId } = c.req.valid("json");
          await host.setModelDefault(target, { provider, modelId });
          return c.body(null, 202);
        },
      )
      .get("/api/thinking", async (c) => c.json({ defaults: await host.thinkingDefaults() }))
      .post(
        "/api/thinking",
        validator("json", (body) => accept(ThinkingInput.validate(body))),
        async (c) => {
          const { role, level } = c.req.valid("json");
          await host.setThinkingDefault(role, level);
          return c.body(null, 202);
        },
      )
      .get("/api/providers", async (c) => c.json(await host.providers()))
      .post(
        "/api/login",
        validator("json", (body) => accept(LoginInput.validate(body))),
        (c) => {
          const { provider, type } = c.req.valid("json");
          host.startLogin(provider, type);
          return c.body(null, 202);
        },
      )
      .get("/api/login", (c) => {
        const login = host.login;
        if (login === undefined) return c.text("no login in progress", 404);
        return streamSSE(c, async (stream) => {
          let sent = 0;
          while (!stream.aborted) {
            while (sent < login.events.length)
              await stream.writeSSE({ data: JSON.stringify(login.events[sent++]) });
            if (login.finished) return;
            await stream.sleep(50);
          }
        });
      })
      .post(
        "/api/login/respond",
        validator("json", (body) => accept(LoginAnswerInput.validate(body))),
        (c) => {
          const login = host.login;
          if (login === undefined) throw new Error("no login in progress");
          const { id, value } = c.req.valid("json");
          login.answer(id, value);
          return c.body(null, 202);
        },
      )
      .post("/api/login/abort", (c) => {
        const login = host.login;
        if (login === undefined) throw new Error("no login in progress");
        login.abort();
        return c.body(null, 202);
      })
      .post(
        "/api/complete",
        validator("json", (body) => accept(CompleteInput.validate(body))),
        async (c) => {
          const { cwd, text, force } = c.req.valid("json");
          return c.json(await host.complete(cwd, text, force ?? false, c.req.raw.signal));
        },
      )
      // A stack trace is the error message: everything the host throws answers as itself.
      .onError((error, c) => c.text(String(error), 500))
      .notFound((c) => c.text("not found", 404))
  );
}
