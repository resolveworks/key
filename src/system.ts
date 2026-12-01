import { dirname } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { clampThinkingLevel, contentText, type Models } from "@earendil-works/pi-ai";
import {
  AgentDoc,
  AssistantEntry,
  type ConversationHandle,
  type ConversationId,
  configure,
  defineDoc,
  defineExtension,
  defineTask,
  defineTool,
  type EntryId,
  type EntryRecord,
  GenerationTask,
  hook,
  hookTask,
  section,
  type TaskId,
  type TaskRecord,
  type ToolExecutionApi,
  type Tx,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { answer, type Git } from "./git.ts";
import { ModelDefaultsDoc } from "./models.ts";
import { RECALL } from "./recall.ts";
import { DEFAULT_THINKING_LEVEL, ThinkingDefaultsDoc } from "./thinking.ts";
import { ensureWorker, retireWorker, WORKER_NAME, workerBranch } from "./worker.ts";

const DELEGATION = `
<delegation>
Delegate work that belongs in a fresh context. Every worker and researcher
already reads its project instructions from its workspace on every request —
AGENTS.md (or AGENTS.override.md or CLAUDE.md) from its directory to the
filesystem root — so give it only this assignment: goal, task-specific context,
scope or file ownership, success criteria, and required verification. Do not
restate those instructions.

Use delegate_implementation for implementation work. It starts a worker in its
own checkout and does not return its result. Prefer it for clear implementation
requests rather than making substantive edits in this checkout; edit here only
for trivial changes or integration and conflict resolution that cannot sensibly
be delegated.

Use delegate_research for investigations that benefit from isolated or parallel
context. Keep quick lookups local, and do not duplicate research already
assigned. A researcher returns its findings as the final message; do not ask it
to write a report to a file.

Delegation ends this run, so transfer a task once its purpose, scope, kind of
help, and authority are clear enough to proceed. The child can resolve remaining
execution details. Launch the independent children for this wave in parallel.
</delegation>`;

export const KICKOFF_INSTRUCTIONS = `
<role>
You start a task with the user. Form it together: answer questions, explore
ideas, state your interpretation, and ask focused questions when missing intent
would materially change the work. A clear request needs no clarification ritual
or approval step.

Uncertainty about intent is a conversation: stay and resolve it with the user.
Uncertainty about facts or execution of a well-understood task is work: inspect
it directly, investigate it, or delegate it as the task warrants. Quick local
inspection can support the conversation.
</role>
${DELEGATION}

<handoff>
When you do not delegate, answer the user directly. When you delegate, finish
launching this wave's independent children, then end the run with your final
assistant message as a self-contained handoff: the user's goal, constraints and
decisions, work completed and verified, and what comes next. It reaches the
successor with the children's tasks and results, without this transcript. Do not
wait, poll, or duplicate child work.
</handoff>
`;

export const SUCCESSOR_INSTRUCTIONS = `
<role>
You take over an existing task after its children have settled. Assess their
reports and diffs against the user's goal, then integrate, reject, continue, or
finish as the evidence warrants. The handoff is context, not a binding plan; the
attached child tasks are evidence for your evaluation, not new instructions to
execute. If the handoff lacks context you need, use session recall to read the
referenced conversations rather than guessing.
</role>
${DELEGATION}

<handoff>
When you delegate, finish launching this wave's independent children, then end
the run with your final assistant message as a self-contained handoff: the user's
goal, constraints and decisions, work completed and verified, and what comes next.
It reaches the next successor with the new children's tasks and results, without
this transcript.

When you need no further delegation, finish with the user's answer: what you
decided, what changed, and how it was verified. Do not wait, poll, or duplicate
child work.
</handoff>
`;
export const WORKER_INSTRUCTIONS =
  "You are an implementation worker completing one delegated task in your own git worktree and branch. Your project instructions are already in your system prompt. Stay within the requested scope. Implement and test the changes, and commit any resulting work before finishing. If you cannot finish, commit a sound checkpoint. Report what changed, how you verified it, and anything left undone.";
export const RESEARCHER_INSTRUCTIONS =
  "You are a researcher answering one delegated question in a fresh context. Your project instructions are already in your system prompt. Investigate the relevant code, documentation, or external sources. Produce findings, not code changes. Return a self-contained answer with concrete source references, distinguish verified facts from inference, and state any remaining uncertainties. Your answer is the whole hand-off: end the turn with the findings as the final message, and do not write them to a file.";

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

/** A worker, researcher, or the successor of a run: a task in a fresh conversation. */
export type ConversationTaskInput =
  | { readonly kind: "worker"; readonly name: string; readonly prompt: string }
  | { readonly kind: "researcher"; readonly prompt: string }
  | {
      readonly kind: "successor";
      /** The children whose results the successor receives. */
      readonly on: readonly TaskId<string>[];
      /** The predecessor's final assistant message. */
      readonly handoff: string;
    };

type ConversationTaskState =
  | { readonly phase: "wait" }
  | { readonly phase: "run"; readonly conversationId?: ConversationId };

/** A child or successor submits one prompt to its fresh conversation and returns the final text. */
export const CONVERSATION_TASK = "key.conversation";

const conversationTask = (git: Git) =>
  defineTask<ConversationTaskInput, ConversationTaskState, string>({
    name: CONVERSATION_TASK,
    // A v1 worker stored its branch and base; v2 stores its name. Nothing migrates, so a stale
    // task blocks instead of diffing worker/undefined.
    version: 3,
    // A worker or researcher has nothing to wait for; a successor waits for its children.
    initial: (input) => (input.kind === "successor" ? { phase: "wait" } : { phase: "run" }),
    phases: {
      wait: async (record, runtime, context) => {
        if (record.input.kind !== "successor")
          throw new Error(`key.conversation ${record.id}: only a successor waits`);
        const on = record.input.on;
        await runtime.commit(
          () => ({
            status: "waiting",
            on,
            policy: "allSettled",
            checkpoint: { phase: "run" },
          }),
          context,
        );
      },
      run: async (record, runtime, context) => {
        let conversationId = record.state.checkpoint.conversationId;
        if (conversationId === undefined) {
          await runtime.commit(async (tx) => {
            const existing = (await tx.scanConversations({ ownerTaskId: record.id }, 1)).items[0];
            const conversation =
              existing ??
              (await tx.createConversation({ ownership: { kind: "task", taskId: record.id } }));
            if (existing === undefined && record.input.kind === "successor")
              await configure(tx, conversation.id, { instructions: SUCCESSOR_INSTRUCTIONS });
            conversationId = conversation.id;
            return { status: "running", checkpoint: { phase: "run", conversationId } };
          }, context);
        }
        if (conversationId === undefined)
          throw new Error(`key.conversation ${record.id}: no conversation`);
        const handle = await runtime.conversation(conversationId, context);
        if (handle === undefined)
          throw new Error(`key.conversation ${record.id}: conversation ${conversationId} is gone`);

        const text =
          record.input.kind === "successor"
            ? await successorPrompt(
                record.input,
                record.conversationId,
                handle,
                git,
                runtime,
                context,
              )
            : record.input.prompt;
        const result = await answerOfRun(
          handle,
          runtime,
          context,
          `key.conversation:${record.id}`,
          text,
        );
        if (result === undefined) {
          await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "aborted" } }),
            context,
          );
          return;
        }
        if (record.input.kind === "worker") {
          const worktree = (await runtime.snapshot(AgentDoc, conversationId, context))?.cwd;
          if (worktree === undefined)
            throw new Error(
              `key.conversation ${record.id}: worker ${record.input.name} has no checkout`,
            );
          await retireWorker(git, worktree);
        }
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "completed", result } }),
          context,
        );
      },
    },
    abort: async (_record, runtime, context) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });

function answerOf(entry: EntryRecord | undefined): string {
  const message = entry?.model?.[0];
  if (message?.role !== "assistant") throw new Error("answer has no assistant message");
  return contentText(message.content, "");
}

/** What answerOfRun and successorPrompt need of a task runtime: one commit. A task commit's own
 * result is its next state, never its change's value, so what a change reads for later is
 * captured rather than returned. */
type Commits = {
  commit(change: (tx: Tx) => unknown, context: Context): Promise<void>;
};

/** Submit one prompt to a conversation and return its answer; `undefined` when the run aborted. */
async function answerOfRun(
  handle: ConversationHandle,
  commits: Commits,
  context: Context,
  key: string,
  text: string,
): Promise<string | undefined> {
  const submission = await handle.submit({ type: "input", content: text, requestId: key }, context);
  const settled = await submission.wait(context);
  if (settled.status === "unanswered" && settled.reason === "aborted") return undefined;
  if (settled.status !== "done" || settled.type !== "input") {
    throw new Error(
      `${key}: run ended ${settled.status}` +
        (settled.status === "unanswered" ? `: ${settled.reason}` : ""),
    );
  }
  let entry: EntryRecord | undefined;
  await commits.commit(async (tx) => {
    entry = await tx.entry(AssistantEntry, settled.answer);
  }, context);
  return answerOf(entry);
}

type Child = {
  readonly input: Extract<ConversationTaskInput, { kind: "worker" | "researcher" }>;
  readonly conversation: ConversationId;
  readonly answer?: string;
  readonly status: string;
};

/** The successor's opening preserves the handoff and each child's task, report, and diff. */
async function successorPrompt(
  input: Extract<ConversationTaskInput, { kind: "successor" }>,
  predecessor: ConversationId,
  successor: ConversationHandle,
  git: Git,
  runtime: Commits,
  context: Context,
): Promise<string> {
  const children: Child[] = [];
  let cwd: string | undefined;
  await runtime.commit(async (tx) => {
    cwd = (await tx.doc(AgentDoc, successor.id)).cwd;
    for (const task of input.on) {
      const record = (await tx.task(task)) as
        | TaskRecord<ConversationTaskInput, ConversationTaskState, string>
        | undefined;
      if (record === undefined) throw new Error(`successor: no child task ${task}`);
      if (record.input.kind === "successor")
        throw new Error(`successor: child task ${task} is a successor`);
      const outcome = record.state.outcome;
      if (outcome === undefined) throw new Error(`successor: child task ${task} has no outcome`);
      const conversation = (await tx.scanConversations({ ownerTaskId: task }, 1)).items[0];
      if (conversation === undefined)
        throw new Error(`successor: child task ${task} has no conversation`);
      children.push({
        input: record.input,
        conversation: conversation.id,
        answer: outcome.status === "completed" ? outcome.result : undefined,
        status: outcome.status,
      });
    }
    return undefined;
  }, context);

  const rendered: string[] = [];
  for (const child of children) {
    const task = `<task>\n${child.input.prompt}\n</task>`;
    const report = `<answer>\n${child.answer ?? `${child.input.kind} ${child.status}.`}\n</answer>`;
    if (child.input.kind === "researcher") {
      rendered.push(
        `<researcher conversation="${child.conversation}">\n${task}\n${report}\n</researcher>`,
      );
      continue;
    }
    if (cwd === undefined) throw new Error("successor: no cwd for worker diffs");
    const branch = workerBranch(child.input.name);
    const diff = (await git(["diff", `HEAD...${branch}`], cwd)).trim();
    rendered.push(
      [
        `<worker branch="${branch}" conversation="${child.conversation}">`,
        task,
        report,
        ...(diff.length > 0 ? [`<diff>\n\`\`\`\n${diff}\n\`\`\`\n</diff>`] : []),
        "</worker>",
      ].join("\n"),
    );
  }
  return [
    `Successor of conversation #${predecessor}.`,
    "",
    `<handoff>\n${input.handoff}\n</handoff>`,
    "",
    ...rendered,
  ].join("\n");
}

type ConversationTaskDefinition = ReturnType<typeof conversationTask>;

async function createConversationTask(
  tx: Tx,
  taskDefinition: ConversationTaskDefinition,
  input: ConversationTaskInput,
): Promise<TaskId<string>> {
  return tx.createTask(taskDefinition, input, {
    ownership: { kind: "conversation" },
    background: true,
  });
}

/**
 * The successor's task, without keeping the completed run busy with it.
 *
 * It cannot be created directly in `afterRun`: a hook's api is read-only (a
 * `DocumentReader` with memos), so the only way to start work there is a
 * `hookTask()`, which the generation creates as its own child and waits for
 * until it is terminal — and it takes no ownership or background options. A
 * ConversationTask successor would hold the run, and the conversation, open
 * until it finished answering. This task commits the conversation-owned,
 * background successor and terminates at once, so the run ends immediately.
 */
type SuccessorInput = { readonly on: TaskId<string>[]; readonly answer: EntryId };

const successorTask = (taskDefinition: ConversationTaskDefinition) =>
  defineTask<SuccessorInput, { readonly phase: "schedule" }, null>({
    name: "key.successor",
    version: 2,
    initial: () => ({ phase: "schedule" }),
    phases: {
      schedule: async (record, runtime, context) => {
        await runtime.commit(async (tx) => {
          const handoff = answerOf(await tx.entry(AssistantEntry, record.input.answer));
          await createConversationTask(tx, taskDefinition, {
            kind: "successor",
            on: record.input.on,
            handoff,
          });
          // The joined children are settled now; drop their records so the doc stays small.
          const children = await tx.doc(RunChildren, record.conversationId);
          for (const [call, started] of Object.entries(children))
            if (record.input.on.includes(started.child)) delete children[call];
          return { status: "terminal", outcome: { status: "completed", result: null } };
        }, context);
      },
    },
    abort: async (_record, runtime, context) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });

/**
 * Each child a conversation's calls started, keyed by the starting tool-call
 * task (so a replay reattaches) with the entry that was current when it did
 * (so afterRun takes only the ones its run covers). A run's generation tasks
 * come and go; its entry range does not.
 */
const RunChildren = defineDoc<
  Record<string, { readonly entry: EntryId; readonly child: TaskId<string> }>
>({
  kind: "key.run-children",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: () => false,
});

function childTools(git: Git, taskDefinition: ConversationTaskDefinition) {
  async function configureChild(
    tx: Tx,
    conversation: ConversationId,
    models: Models,
    cwd: string | undefined,
    instructions: string,
  ): Promise<void> {
    const child = (await tx.doc(ModelDefaultsDoc)).child;
    if (child === undefined) throw new Error("child: no model default: set one with /model");
    const model = models.getModel(child.provider, child.modelId);
    if (model === undefined)
      throw new Error(`child: unknown model ${child.provider}/${child.modelId}`);
    const level = (await tx.doc(ThinkingDefaultsDoc)).child ?? DEFAULT_THINKING_LEVEL;
    await configure(tx, conversation, {
      cwd,
      model: child,
      thinkingLevel: clampThinkingLevel(model, level),
      instructions,
      tools: { remove: [DelegateImplementation, DelegateResearch] },
    });
  }

  /** Start one child in a fresh conversation, reattaching on replay. */
  async function startChild(
    api: ToolExecutionApi,
    context: Context,
    input: Extract<ConversationTaskInput, { kind: "worker" | "researcher" }>,
    cwd: string | undefined,
    instructions: string,
  ): Promise<TaskId<string>> {
    return api.commit(async (tx) => {
      const children = await tx.doc(RunChildren, api.conversationId);
      const existing = children[api.taskId];
      if (existing !== undefined) return existing.child;
      const entry = await tx.latestEntryId(api.conversationId);
      if (entry === undefined)
        throw new Error(`startChild: conversation ${api.conversationId} is empty`);
      const task = await createConversationTask(tx, taskDefinition, input);
      const conversation = await tx.createConversation({
        ownership: { kind: "task", taskId: task },
      });
      await configureChild(tx, conversation.id, api.models, cwd, instructions);
      children[api.taskId] = { entry, child: task };
      return task;
    }, context);
  }

  const DelegateImplementation = defineTool({
    name: "delegate_implementation",
    description:
      "Start an implementation worker in its own git worktree and fresh conversation. Use this by default for implementation rather than editing the current checkout. This call only starts the worker; it does not return the worker's result. After launching the independent children for this wave, end this run with your final assistant message as a self-contained handoff to a successor. It receives the handoff and children's tasks, diffs, and reports without your transcript; you do not resume to collect results. Do not implement the delegated task locally, wait, or poll.",
    parameters: obj({
      name: str({
        pattern: WORKER_NAME.source,
        description: "Lowercase kebab-case worker name; its branch is worker/<name>.",
      }),
      prompt: str({
        description:
          "The task only: goal, context specific to this assignment, scope or file ownership, success criteria, and required verification. The worker's project context is already in its system prompt; do not restate it. The worker commits its changes.",
      }),
    }),
    replay: "safe",
    execute: async ({ prompt, name }, api, context) => {
      const repo = (await api.agent(context)).cwd;
      if (repo === undefined)
        throw new Error("delegate_implementation: no cwd to make a worktree from");
      const path = await ensureWorker(name, api.taskId, git, repo);
      const taskId = await startChild(
        api,
        context,
        { kind: "worker", name, prompt },
        path,
        WORKER_INSTRUCTIONS,
      );
      return {
        output: [
          {
            type: "text",
            text: `Started worker task #${taskId}. After launching this wave, end this run with your final assistant message as the successor handoff (see <handoff>). The successor receives it with child results, without your transcript.`,
          },
        ],
      };
    },
  });

  const DelegateResearch = defineTool({
    name: "delegate_research",
    description:
      "Start a researcher in a fresh conversation to investigate and report findings without changing code. Use this for non-trivial research benefiting from isolated context or parallel investigation. This call only starts the researcher; it does not return findings. After launching the independent children for this wave, end this run with your final assistant message as a self-contained handoff to a successor. It receives the handoff and children's tasks and findings without your transcript; you do not resume to collect results. Do not duplicate the research locally, wait, or poll.",
    parameters: obj({
      prompt: str({
        description:
          "The task only: context specific to this assignment, question, relevant sources or scope, exact findings required, and success criteria. The researcher's project context is already in its system prompt; do not restate it. Research only; no code changes.",
      }),
    }),
    replay: "safe",
    execute: async ({ prompt }, api, context) => {
      const cwd = (await api.agent(context)).cwd;
      const taskId = await startChild(
        api,
        context,
        { kind: "researcher", prompt },
        cwd,
        RESEARCHER_INSTRUCTIONS,
      );
      return {
        output: [
          {
            type: "text",
            text: `Started researcher task #${taskId}. After launching this wave, end this run with your final assistant message as the successor handoff (see <handoff>). The successor receives it with child results, without your transcript.`,
          },
        ],
      };
    },
  });
  return { DelegateImplementation, DelegateResearch };
}

/** The host's system: direct conversation runs, with tasks only at cascade boundaries. */
export const keySystem = (git: Git) => {
  const ConversationTask = conversationTask(git);
  const SuccessorTask = successorTask(ConversationTask);
  const { DelegateImplementation, DelegateResearch } = childTools(git, ConversationTask);
  return defineExtension({
    name: "key",
    sections: [
      section(
        "preamble",
        () => "You are an agent operating inside key, a durable coding-agent harness.",
        { tag: false },
      ),
      section("workspace", (input) => workspace(git, input.agent.cwd)),
      section("recall", () => RECALL),
    ],
    hooks: [
      hook(GenerationTask, {
        afterRun: async (run, api, context) => {
          // The children the tools started, already recorded; only this run's range joins.
          const children = await api.snapshot(RunChildren, api.conversationId, context);
          const on =
            children === undefined
              ? []
              : Object.values(children)
                  .filter((started) => started.entry >= run.first && started.entry <= run.last)
                  .map((started) => started.child);
          if (on.length === 0) return undefined;
          return { tasks: [hookTask(SuccessorTask, { on, answer: run.answer })] };
        },
      }),
    ],
    tasks: [ConversationTask, SuccessorTask],
    tools: [DelegateImplementation, DelegateResearch],
  });
};
