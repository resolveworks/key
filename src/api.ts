// hono routes over the host: schema-checked bodies, SSE for the two streams.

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
import { TARGETS } from "./defaults.ts";
import type { Host, Summary } from "./host.ts";
import { ROLES } from "./models.ts";
import { THINKING_LEVELS } from "./thinking.ts";

/** A prompt: at least one character that is not whitespace. */
const Prompt = str({ pattern: "\\S" });

const ModelRefInput = obj({ provider: str({ minLength: 1 }), modelId: str({ minLength: 1 }) });

const ModelScopeInput = arr(ModelRefInput, { minItems: 1, uniqueItems: true });

const RunInput = compile(
  obj({
    prompt: Prompt,
    cwd: str({ minLength: 1 }),
    model: opt(ModelRefInput),
    scope: opt(ModelScopeInput),
  }),
);

const MessageInput = compile(obj({ prompt: Prompt }));

const ForkInput = compile(obj({ at: opt(num()) }));

const CwdInput = compile(obj({ path: str({ minLength: 1 }), cwd: opt(str({ minLength: 1 })) }));

const CompleteInput = compile(obj({ cwd: str({ minLength: 1 }), text: str(), force: opt(bool()) }));

const DefaultTarget = oneOf(TARGETS);

const RoleInput = oneOf(ROLES);

const RoleModelsInput = compile(
  obj({ role: RoleInput, scope: ModelScopeInput, default: ModelRefInput }),
);

const RoleDefaultInput = compile(
  obj({ role: RoleInput, provider: str({ minLength: 1 }), modelId: str({ minLength: 1 }) }),
);

const ConversationModelInput = compile(
  obj({
    provider: str({ minLength: 1 }),
    modelId: str({ minLength: 1 }),
    saveDefault: opt(bool()),
  }),
);

const CycleInput = compile(obj({ direction: oneOf(["forward", "backward"]) }));

const ScopeInput = compile(obj({ scope: ModelScopeInput }));

const ThinkingInput = compile(obj({ target: DefaultTarget, level: oneOf(THINKING_LEVELS) }));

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
  GET  /api/conversations/:id          one transcript window, then changes (SSE)
  GET  /api/conversations/:id/entries  page entries behind or between the windows
  POST /api/run                        {prompt, cwd, model?, scope?} → {conversation}: start a conversation
  POST /api/cwd                        {path, cwd?} → {cwd}: resolve a real directory on the host
  POST /api/complete                   {cwd, text, force}: the host's completion of one prompt line
  POST /api/conversations/:id/messages  {prompt}: message a conversation
  POST /api/conversations/:id/abort     interrupt a conversation: abort its current run
  POST /api/conversations/:id/fork      {at?}: fork a conversation after that entry, or empty without one
  GET  /api/models                     the available catalog and each role's stored models
  POST /api/models/roles               {role, scope, default}: replace one role's models
  POST /api/models/roles/default       {role, provider, modelId}: point one role's default
  GET  /api/conversations/:id/models   a conversation's role, model, and scope
  POST /api/conversations/:id/model    {provider, modelId, saveDefault?}: switch its model
  POST /api/conversations/:id/model/cycle {direction}: step through its scope
  POST /api/conversations/:id/scope    {scope}: replace its model scope
  GET  /api/thinking                   the levels conversations and children run at
  POST /api/thinking                   {target, level}: set one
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
          // The stats answer what only the host knows, and change only when the place or model
          // does: send them then, never once per transcript frame. Context size changes each frame.
          let statsFor: string | undefined;
          const send = async (view: ConversationView) => {
            const agent = view.docs["pi.agent"] as AgentState | undefined;
            const key = JSON.stringify([agent?.cwd, agent?.model]);
            const stats = key === statsFor ? undefined : await host.stats(view);
            statsFor = key;
            const contextTokens = await host.contextTokens(id);
            await stream.writeSSE({ data: JSON.stringify({ view, stats, contextTokens }) });
          };
          await send(watch.value);
          // The looker may leave before the first frame lands: the abort already stopped the watch.
          if (stream.aborted) return;
          watch.start(async (call) => {
            if (call.kind === "value") await send(call.value);
          });
          while (!stream.aborted) await stream.sleep(1000); // keepalive, and the exit on disconnect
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
      .post(
        "/api/run",
        validator("json", (body) => accept(RunInput.validate(body))),
        async (c) => {
          const { prompt, cwd, model, scope } = c.req.valid("json");
          const conversation = await host.run(cwd, prompt, { model, scope });
          return c.json({ conversation }, 202);
        },
      )
      .post(
        "/api/cwd",
        validator("json", (body) => accept(CwdInput.validate(body))),
        (c) => {
          const { path, cwd } = c.req.valid("json");
          return c.json({ cwd: host.resolveCwd(path, cwd) });
        },
      )
      .get("/api/conversations/:id/models", async (c) =>
        c.json(await host.conversationModels(Number(c.req.param("id")))),
      )
      .post(
        "/api/conversations/:id/model",
        validator("json", (body) => accept(ConversationModelInput.validate(body))),
        async (c) => {
          const { provider, modelId, saveDefault } = c.req.valid("json");
          return c.json(
            await host.setConversationModel(
              Number(c.req.param("id")),
              { provider, modelId },
              { saveDefault: saveDefault ?? false },
            ),
          );
        },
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
        "/api/conversations/:id/scope",
        validator("json", (body) => accept(ScopeInput.validate(body))),
        async (c) => {
          const { scope } = c.req.valid("json");
          return c.json({
            scope: await host.setConversationScope(Number(c.req.param("id")), scope),
          });
        },
      )
      .get("/api/models", async (c) => c.json(await host.modelSettings()))
      .post(
        "/api/models/roles",
        validator("json", (body) => accept(RoleModelsInput.validate(body))),
        async (c) => {
          const { role, scope, default: ref } = c.req.valid("json");
          await host.setRoleModels(role, { scope, default: ref });
          return c.body(null, 202);
        },
      )
      .post(
        "/api/models/roles/default",
        validator("json", (body) => accept(RoleDefaultInput.validate(body))),
        async (c) => {
          const { role, provider, modelId } = c.req.valid("json");
          await host.setRoleDefault(role, { provider, modelId });
          return c.body(null, 202);
        },
      )
      .get("/api/thinking", async (c) => c.json({ defaults: await host.thinkingDefaults() }))
      .post(
        "/api/thinking",
        validator("json", (body) => accept(ThinkingInput.validate(body))),
        async (c) => {
          const { target, level } = c.req.valid("json");
          await host.setThinkingDefault(target, level);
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
