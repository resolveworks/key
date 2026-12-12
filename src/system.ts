import { existsSync } from "node:fs";
import { dirname } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { clampThinkingLevel, contentText, type Models } from "@earendil-works/pi-ai";
import {
  AgentDoc,
  AssistantEntry,
  configure,
  defineExtension,
  defineTool,
  section,
  type TaskId,
  type ToolExecutionApi,
  ToolTask,
  type ToolTaskInput,
  type Tx,
} from "@earendil-works/pi-durable";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { HOST, RECALL } from "./context.ts";
import { answer, type Git } from "./git.ts";
import {
  availableModelKeys,
  effectiveSelection,
  ModelPreferencesDoc,
  modelDefault,
  modelName,
} from "./models.ts";
import { DEFAULT_THINKING_LEVEL, ThinkingDefaultsDoc } from "./thinking.ts";
import { ensureWorker, retireWorker, workerBranch } from "./worker.ts";

const DELEGATE = "delegate";
const SUBAGENT_ROLES = ["worker", "researcher"] as const;
type SubagentRole = (typeof SUBAGENT_ROLES)[number];

export const AGENT_INSTRUCTIONS = `
<role>
Handle the user's request directly by default. Answer, investigate, or implement
as requested. A goal or plan alone is not a request to start implementing it.
Bring decisions that materially affect the outcome or scope to the user before
acting on them or assigning that work. For minor gaps, use a reasonable assumption.
</role>
<delegation>
Use subagents when a separate context helps, such as when reading a large body
of material would crowd out the main conversation. Keep quick lookups and tightly
coupled work local. Give each child one small question or change with a clear
scope and expected result.

Check important findings against the evidence. Review a worker's changes
against the request before integrating them.
</delegation>
<work>
For changes, report what changed, what verification actually ran, and any
remaining limitations.
</work>`;

export const WORKER_INSTRUCTIONS =
  "You are an implementation worker completing one delegated task in your own git worktree and branch. Your project instructions are already in your system prompt. Stay within the requested scope. Implement and test the changes, and commit any resulting work before finishing. If you cannot finish, commit a sound checkpoint. Report what changed, how you verified it, and anything left undone.";
export const RESEARCHER_INSTRUCTIONS =
  "You are a researcher answering one delegated question in a fresh context. Your project instructions are already in your system prompt. Investigate the relevant code, documentation, or external sources. Produce findings, not code changes. Return a self-contained answer with concrete source references, distinguish verified facts from inference, and state any remaining uncertainties. Return your findings in the final message, not in a report file.";

/** What a conversation's prompt states about where it runs: its directory, branch, and repository. */
async function workspace(git: Git, cwd: string | undefined): Promise<string | undefined> {
  if (cwd === undefined) return undefined;
  const commonDir = (
    await answer(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd, git)
  )?.trim();
  if (!commonDir) return `Your workspace is ${cwd}.`;
  const repo = dirname(commonDir);
  const branch = (await answer(["symbolic-ref", "--quiet", "--short", "HEAD"], cwd, git))?.trim();
  return branch
    ? `Your workspace is ${cwd}, on branch ${branch} of ${repo}.`
    : `Your workspace is ${cwd}, at a detached HEAD of ${repo}.`;
}

/** A delegated child's role and human-facing purpose. */
export type Delegation = {
  readonly kind: SubagentRole;
  readonly description: string;
};

/** Read a delegation from the call that owns the child. */
export async function delegationOf(tx: Tx, taskId: TaskId): Promise<Delegation | undefined> {
  const owner = (await tx.task(taskId)) as
    | { readonly kind: string; readonly input: unknown }
    | undefined;
  if (owner?.kind !== ToolTask.definition.name) return undefined;
  const input = owner.input as ToolTaskInput;
  const entry =
    input.kind === "model" ? await tx.entry(AssistantEntry, input.assistant) : undefined;
  const message = entry?.model?.[0];
  const call =
    input.kind === "nested"
      ? input.call
      : message?.role === "assistant"
        ? message.content.find((part) => part.type === "toolCall" && part.id === input.callId)
        : undefined;
  if (call?.type !== "toolCall") throw new Error(`delegation: task #${taskId} has no tool call`);
  if (call.name !== DELEGATE) return undefined;
  const { role: kind, description } = call.arguments;
  if (kind !== "worker" && kind !== "researcher")
    throw new Error(`delegation: task #${taskId} has no subagent role`);
  if (typeof description !== "string")
    throw new Error(`delegation: task #${taskId} has no description`);
  return { kind, description };
}

/** One child's report, read from the answer its run committed. */
async function answerOfRun(
  handle: Awaited<ReturnType<ToolExecutionApi["conversation"]>>,
  api: ToolExecutionApi,
  context: Context,
  requestId: string,
  prompt: string,
): Promise<string> {
  if (handle === undefined) throw new Error(`${requestId}: child conversation is gone`);
  const settled = await (
    await handle.submit({ type: "input", content: prompt, requestId }, context)
  ).wait(context);
  if (settled.status !== "done" || settled.type !== "input") {
    throw new Error(
      `${requestId}: run ended ${settled.status}` +
        (settled.status === "unanswered" ? `: ${settled.reason}` : ""),
    );
  }
  const entry = await api.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
  const message = entry?.model?.[0];
  if (message?.role !== "assistant")
    throw new Error(`${requestId}: answer has no assistant message`);
  return contentText(message.content, "");
}

export function rootTools(git: Git) {
  const Delegate = defineTool({
    name: DELEGATE,
    description:
      "Run one bounded assignment in a fresh conversation. The call waits for the child's report.",
    parameters: obj({
      role: oneOf(SUBAGENT_ROLES, {
        description:
          "Use worker to implement and commit changes in its own git worktree and branch. Use researcher to investigate read-only in the parent checkout and return findings, not code changes.",
      }),
      name: str({
        pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$",
        description:
          "Lowercase kebab-case subagent name. A worker uses branch worker/<name>; a researcher uses it to label its findings.",
      }),
      description: str({
        description:
          "A short, one-line description of the work, shown to the user in the conversation list.",
      }),
      prompt: str({
        description:
          "The child does not inherit the parent transcript. Give it a self-contained assignment: include the context, decisions, and constraints it needs, and say what to return.",
      }),
      model: opt(
        str({
          description:
            "A model from the shared subagent shortlist as provider/model-id; omit it to use the subagent default.",
        }),
      ),
    }),
    replay: "safe",
    execute: async ({ role, prompt, name, model }, api, context) => {
      const worker = role === "worker";
      let child = await api.commit(
        async (tx) => (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0]?.id,
        context,
      );
      const resumed = child !== undefined;
      let worktree: string | undefined;
      if (child === undefined) {
        const parentCwd = (await api.agent(context)).cwd;
        const available = availableModelKeys(
          await api.models.getAvailable(undefined, { signal: context.abortSignal }),
        );
        const ref = await api.commit(async (tx) => {
          const preferences = await tx.doc(ModelPreferencesDoc);
          const selection = effectiveSelection(preferences.subagent, available);
          if (model === undefined) return { ...modelDefault("subagent", selection) };
          const requested = selection.scope.find((member) => modelName(member) === model);
          if (requested === undefined)
            throw new Error(`subagent: ${model} is not in the model scope`);
          return { ...requested };
        }, context);
        if (worker) {
          if (parentCwd === undefined) throw new Error("delegate: no cwd to make a worktree from");
          worktree = await ensureWorker(name, api.taskId, git, parentCwd);
        }
        child = await api.commit(async (tx) => {
          const selected = api.models.getModel(ref.provider, ref.modelId);
          if (selected === undefined) throw new Error(`subagent: unknown model ${modelName(ref)}`);
          const created = await tx.createConversation({
            ownership: { kind: "task", taskId: api.taskId },
          });
          const level = (await tx.doc(ThinkingDefaultsDoc))[role] ?? DEFAULT_THINKING_LEVEL;
          await configure(tx, created.id, {
            cwd: worktree ?? parentCwd,
            model: ref,
            thinkingLevel: clampThinkingLevel(selected, level),
            instructions: worker ? WORKER_INSTRUCTIONS : RESEARCHER_INSTRUCTIONS,
            extensions: { remove: [RootTools] },
          });
          return created.id;
        }, context);
      } else if (worker) {
        const childId = child;
        worktree = await api.commit(async (tx) => (await tx.doc(AgentDoc, childId)).cwd, context);
        if (worktree === undefined) throw new Error(`delegate: worker ${name} has no checkout`);
      }
      await api.details({ conversationId: child }, context);
      const report = await answerOfRun(
        await api.conversation(child, context),
        api,
        context,
        `delegate:${api.taskId}`,
        prompt,
      );
      // A replay after retirement need not remove a checkout twice.
      if (worktree !== undefined && (!resumed || existsSync(worktree)))
        await retireWorker(git, worktree);
      const heading = worker
        ? `Worker ${name} finished on branch ${workerBranch(name)}.`
        : `Researcher ${name} finished.`;
      return {
        output: [{ type: "text", text: `${heading}\n\n${report}` }],
        details: { conversationId: child },
      };
    },
  });
  const RootTools = defineExtension({
    name: "root-tools",
    tools: [Delegate],
    sections: [section("host", () => HOST)],
  });
  return RootTools;
}

/** The shared sections for root conversations and their delegates. */
export const keySystem = (git: Git, models: Models) => {
  return defineExtension({
    name: "key",
    sections: [
      section(
        "preamble",
        () => "You are an agent operating inside key, a durable coding-agent harness.",
        { tag: false },
      ),
      section("workspace", (input) => workspace(git, input.agent.cwd)),
      section(
        "recall",
        ({ conversationId }) =>
          `Your conversation ID in Key's session store is ${conversationId}.\n${RECALL}`,
      ),
      section("delegation_models", async (input, context) => {
        if (!input.agent.tools.some(({ name }) => name === DELEGATE)) return undefined;
        const [preferences, available] = await Promise.all([
          input.read.snapshot(ModelPreferencesDoc, context),
          models.getAvailable(undefined, { signal: context.abortSignal }),
        ]);
        const { scope, default: preferred } = effectiveSelection(
          preferences?.subagent,
          availableModelKeys(available),
        );
        if (preferred === undefined && scope.length === 0) return "No subagent models available.";
        const instruction =
          preferred === undefined
            ? "No subagent default is available; specify a model from the shortlist."
            : "Omit model to use the subagent default; specify model only when another scoped model better fits the task.";
        return `${instruction}\nsubagent: ${scope.map(modelName).join(", ") || "(none)"} (default ${preferred === undefined ? "(unset)" : modelName(preferred)})`;
      }),
    ],
  });
};
