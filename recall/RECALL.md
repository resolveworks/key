# Recall

Key keeps every conversation in one SQLite file, `$KEY_DATA_DIR/session.sqlite`, mounted read-only
here. The schema is the interface: inspect it, project the JSON paths you want, and query the store.
`record` blobs are large — prompts and tool output included — so select only the columns and paths
you need; read a whole record when you want all of it.

```bash
DB="$KEY_DATA_DIR/session.sqlite"
sqlite3 -readonly "$DB" ".schema conversations" ".schema entries"
```

SQLite's WAL serves this reader while the host writes: replies and edits still go through key, and
`-readonly` keeps it that way.

## Tables

```
conversations(id, owner_conversation_id, owner_task_id, record)
entries(id, conversation_id, head, commit_seq, record)
tasks(id, conversation_id, kind, status, record)
submissions(id, conversation_id, status, record)
documents(id, kind, scope_kind, owner_id, record)
document_revisions(document_id, seq, kind, content)
```

- `conversations.record` is `{"id":N}`. A fork adds `"parent":{"conversationId":P,"at":E}`; both
  owner columns mirror in `"owner":{"conversationId":P,"taskId":T}`. A root has neither edge.
- `entries.record` is one immutable transcript record:
  `{"id":E,"conversationId":C,"kind":"pi.user","model":[message],"data":…,"byTaskId":T}`.
  `model` is what the model saw; `data` is application JSON, such as a tool result's diagnostics.
- `entries.head` is the first entry of the active context: null for an ordinary entry, the entry
  itself for a reset, the first kept entry for a compaction. Older entries stay in the table.
- `kind` is `pi.user`, `pi.assistant`, `pi.tool-result`, `pi.system`, `pi.reset`, or `pi.compaction`;
  any other kind is an extension's own display entry.
- `tasks`, `submissions`, `documents`, and `document_revisions` are key's bookkeeping: durable work,
  queued inputs, and per-conversation state such as `pi.agent` (model, cwd, instructions) and
  `pi.usage` (spend). Where they have a `kind` column, it stores a JSON string, so compare
  `kind = '"pi.agent"'`.

An entry's `conversation_id` is the conversation that wrote it. `conversations.owner_conversation_id`
is the creator edge for cascade children: a delegation names the conversation and the
`key.conversation` task that started it. `conversations.record.parent` is the fork edge: a fork
inherits its ancestor's entries through `parent.at`, inclusive, and continues on its own.

## Messages

`model` is a pi-ai message array, usually one message.

- `pi.user`: `{role:"user", content: string or blocks, timestamp}`
- `pi.assistant`: `{role:"assistant", content: [thinking, text, and toolCall blocks], timestamp, usage, stopReason, provider, model}`
- `pi.tool-result`: `{role:"toolResult", toolName, toolCallId, content: [text blocks], isError, timestamp}`
- `pi.system`: `{role:"system", content:"", sections:{…}, toolsAdded:[…], timestamp}`
- `pi.reset`: no `model` for a plain reset, or a handoff `[userMessage]`; `head` is the entry itself
- `pi.compaction`: `[userMessage]` holding the wrapped summary; `head` is the first kept entry

Useful paths:

```
$.kind                                  entry kind
$.model[0].content                      user text, or an assistant/tool-result block array
$.model[0].content[].text               assistant text and tool output
$.model[0].content[].thinking           assistant thinking
$.model[0].content[].name/.arguments    tool call name and arguments
$.model[0].sections                     system prompt sections
$.model[0].timestamp                    message time, epoch ms
$.data                                  application JSON, when present
$.byTaskId                              task that wrote the entry
```

## IDs and order

Every record — conversation, entry, task, submission, document — draws from one ID sequence. IDs
rise over time and interleave: a conversation's entries are not contiguous, and a number is an entry
id or a conversation id only by the table it comes from. Sort entries by `id` for creation order and
sort conversations by `id` the same way. `commit_seq` is the store's commit order. Timestamps live in
messages, not columns.

A conversation's own entries are `where conversation_id = :id`. Its visible transcript is its fork
chain: walk `record.parent` to the root, cutting each ancestor's segment at `parent.at`, and read
root to leaf. `at` is inclusive and the parent's later entries are not inherited; with one ID
sequence, ordering the union by `id` is already root to leaf.

## Queries

Recent conversations, with their edges and opening ask:

```bash
sqlite3 -readonly "$KEY_DATA_DIR/session.sqlite" <<'SQL'
with recursive lineage(id, root) as (
  select id, id from conversations
  union all
  select lineage.id, json_extract(c.record, '$.parent.conversationId')
    from lineage
    join conversations c on c.id = lineage.root
   where json_extract(c.record, '$.parent') is not null
),
roots(id, root) as (
  select id, min(root) from lineage group by id
)
select c.id,
       c.owner_conversation_id as owner,
       json_extract(c.record, '$.parent.conversationId') as forked_from,
       json_extract(c.record, '$.parent.at') as forked_at,
       (select substr(json_extract(e.record, '$.model[0].content'), 1, 100)
          from entries e
         where e.conversation_id = roots.root
           and json_extract(e.record, '$.kind') = 'pi.user'
         order by e.id limit 1) as opening
  from conversations c
  join roots on roots.id = c.id
 order by c.id desc
 limit 25;
SQL
```

A fork's `opening` is inherited from its root, not the fork's own first turn. Children of a
conversation are the reverse edge:

```bash
sqlite3 -readonly "$KEY_DATA_DIR/session.sqlite" -cmd ".param set :id 42" <<'SQL'
select id from conversations where owner_conversation_id = :id order by id;
SQL
```

Find text, projecting an excerpt rather than the whole record:

```bash
sqlite3 -readonly "$KEY_DATA_DIR/session.sqlite" \
  -cmd ".param set :term 'drop schema'" <<'SQL'
select e.id, e.conversation_id,
       json_extract(e.record, '$.kind') as kind,
       substr(coalesce(json_extract(e.record, '$.model[0].content'), ''), 1, 200) as excerpt
  from entries e
 where instr(lower(e.record), lower(:term)) > 0
 order by e.id;
SQL
```

The match reaches the whole record, tool output and system prompt included; narrow it with
`json_extract(record, '$.kind')` or add `and conversation_id = :id`. Read a hit exactly by its id:
`sqlite3 -readonly "$KEY_DATA_DIR/session.sqlite" "select record from entries where id = 123"`.

A conversation's human turns, with `jq` parsing the record and projecting the text:

```bash
sqlite3 -json -readonly "$KEY_DATA_DIR/session.sqlite" -cmd ".param set :id 42" \
  "select id, record from entries where conversation_id = :id and json_extract(record, '$.kind') = 'pi.user' order by id" \
| jq -r '.[] | (.record | fromjson) as $record | "\(.id)  " + ($record.model[0].content | if type == "string" then . else [.[] | .text? // empty] | join(" ") end)'
```

One entry, with only the fields you chose:

```bash
sqlite3 -json -readonly "$KEY_DATA_DIR/session.sqlite" -cmd ".param set :id 88" \
  "select record from entries where id = :id" \
| jq '.[0].record | fromjson | {id, kind, role: .model[0].role, content: .model[0].content}'
```

A conversation's whole fork chain:

```bash
sqlite3 -readonly "$KEY_DATA_DIR/session.sqlite" -cmd ".param set :id 42" <<'SQL'
with recursive chain(conversation, upper) as (
  select :id, 9223372036854775807
  union all
  select json_extract(c.record, '$.parent.conversationId'),
         min(chain.upper, json_extract(c.record, '$.parent.at'))
    from chain
    join conversations c on c.id = chain.conversation
   where json_extract(c.record, '$.parent') is not null
)
select e.id, e.conversation_id,
       json_extract(e.record, '$.kind') as kind,
       substr(coalesce(json_extract(e.record, '$.model[0].content'), ''), 1, 120) as excerpt
  from chain
  join entries e on e.conversation_id = chain.conversation and e.id <= chain.upper
 order by e.id;
SQL
```

Add `and json_extract(e.record, '$.kind') = 'pi.user'` to the last select when only the asks matter.

## Flows

- _"When or where did we do X?"_ → the text query → conversation and entry ids → the chain, or a
  range around the hit.
- _"What did we decide about X?"_ → the human turns → the assistant entries around them.
- _"Our last conversation"_ → the conversations query, first row.
- _"What did that child do?"_ → the owner query from the parent, then the child's chain.
