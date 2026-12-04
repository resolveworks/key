import type { Op } from "@earendil-works/chord/delta";
import {
  unknown as anyJson,
  arr,
  bool,
  int,
  lit,
  map,
  num,
  obj,
  oneOf,
  opt,
  type Schema,
  type Static,
  str,
  union,
} from "@earendil-works/pi-schema";

const open = { open: true } as const;

const Text = obj({ type: lit("text"), text: str() }, open);
const Thinking = obj({ type: lit("thinking"), thinking: str() }, open);
const Image = obj({ type: lit("image"), mimeType: str(), data: str() }, open);
const ToolCall = obj(
  { type: lit("toolCall"), id: str(), name: str(), arguments: map(anyJson()) },
  open,
);
const AssistantContent = arr(union([Text, Thinking, ToolCall]));
const MediaContent = arr(union([Text, Image]));
const UserContent = union([str(), MediaContent]);

const Spend = {
  input: num(),
  output: num(),
  cacheRead: num(),
  cacheWrite: num(),
};
const Usage = obj(
  {
    ...Spend,
    totalTokens: num(),
    cost: obj({ ...Spend, total: num() }, open),
  },
  open,
);

const Message = union([
  obj({ role: lit("user"), content: UserContent }, open),
  obj(
    {
      role: lit("assistant"),
      content: AssistantContent,
      usage: Usage,
      stopReason: str(),
      errorMessage: opt(str()),
    },
    open,
  ),
  obj(
    {
      role: lit("toolResult"),
      content: MediaContent,
      toolCallId: str(),
      toolName: str(),
      isError: bool(),
      details: opt(anyJson()),
    },
    open,
  ),
  obj({ role: lit("system"), content: union([str(), arr(Text)]) }, open),
]);

const Entry = obj(
  { id: int(), conversationId: int(), kind: str(), model: opt(arr(Message)) },
  open,
);
const Model = obj({ provider: str(), modelId: str() }, open);
const Agent = obj({ cwd: opt(str()), model: opt(Model), thinkingLevel: opt(str()) }, open);
const Generation = obj(
  {
    message: opt(
      obj(
        {
          content: AssistantContent,
          stopReason: opt(str()),
          errorMessage: opt(str()),
        },
        open,
      ),
    ),
  },
  open,
);
const ToolSlot = obj(
  {
    callId: str(),
    name: str(),
    status: str(),
    output: opt(str()),
    details: opt(anyJson()),
    entry: opt(int()),
  },
  open,
);
const Live = obj(
  {
    run: opt(obj({}, open)),
    generation: opt(Generation),
    tools: opt(arr(ToolSlot)),
  },
  open,
);
const InboxItem = union([
  obj({ id: int(), mode: oneOf(["steer", "followUp"]), content: UserContent }, open),
  obj({ id: int(), mode: lit("write"), entry: obj({}, open) }, open),
]);
const Docs = obj(
  {
    "pi.agent": opt(Agent),
    "pi.live": opt(Live),
    "pi.inbox": opt(obj({ items: arr(InboxItem) }, open)),
    "pi.usage": opt(obj({ models: map(Usage), tools: map(Usage) }, open)),
  },
  open,
);

const viewFields = {
  conversation: obj({ id: int() }, open),
  before: opt(int()),
};
const Stats = obj({ contextWindow: num(), branch: opt(str()) }, open);

/** Check the reconstructed view without walking its entries and documents each tick. */
export const TranscriptViewEnvelope = obj(
  { ...viewFields, entries: { type: "array" }, docs: obj({}, open) },
  open,
);

/** The entire replica on the transcript stream, including fields the UI does not read. */
export const TranscriptSnapshot = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  ...obj(
    {
      view: obj({ ...viewFields, entries: arr(Entry), docs: Docs }, open),
      stats: Stats,
      contextTokens: num(),
    },
    open,
  ),
};

export type TranscriptSnapshot = Static<typeof TranscriptSnapshot>;

// Chord checks the tuples as it applies them; the envelope only checks for the array.
export const TranscriptDelta = obj({
  ops: { type: "array" } as Schema<readonly Op[]>,
  stats: opt(Stats),
  contextTokens: opt(num()),
});
export type TranscriptDelta = Static<typeof TranscriptDelta>;
