# Recall

Use recall for what we discussed, decided, or tried. Use Git for what changed. Use both to connect
a decision to a change.

Key mounts the session store read-only. Inspect the live SQL schema:

```bash
DB="${XDG_DATA_HOME:-$HOME/.local/share}/key/session.sqlite"
sqlite3 -readonly "$DB" ".schema conversations" ".schema entries"
```

For the JSON inside `record`, read these declarations from the installed packages. They are next
to this guide, not in the current project:

- `pi-durable.d.ts`: `ConversationRecord` and `EntryRecord`.
- `pi-ai.d.ts`: `Message` and its content blocks.

These queries read stored history, not the exact context sent to the model. Select the fields you
need; a whole record can include large prompts or tool outputs.

## Find this conversation's owner or fork source

Replace `42` with the conversation ID in your `<recall>` prompt section:

```bash
sqlite3 -readonly "$DB" -cmd '.param set :id 42' <<'SQL'
select owner_conversation_id,
       record ->> '$.parent.conversationId' as fork_source_id,
       record ->> '$.parent.at' as fork_entry_id
  from conversations where id = :id;
SQL
```

The owner is the conversation that delegated the task, not a source of inherited history. A fork
source is where the inherited transcript came from, through the fork entry (inclusive). Repeat the
lookup with either ID to follow that link. A new conversation started from scratch or a fork made
without history has no link to a previous conversation.

## Find an earlier decision

Start with user text from top-level conversations. Replace `42` with your conversation ID if you
have no owner, or follow owner links to the top-level ID if you are a delegate. Use a phrase from
the discussion. This skips the current top-level conversation and excludes delegates.

```bash
sqlite3 -readonly "$DB" <<'SQL'
with input(current_id, term) as (values (42, 'similarity propagation')),
user_text as (
  select e.id, e.conversation_id,
         case when b.type = 'text' then b.value
              when b.value ->> 'type' = 'text' then b.value ->> 'text' end as text
    from entries e
    join conversations c on c.id = e.conversation_id
    join json_each(e.record, '$.model') m
    join json_each(m.value, '$.content') b
   where c.owner_conversation_id is null
     and e.record ->> 'kind' = 'pi.user'
), hits as (
  select id, conversation_id, text, instr(lower(text), lower(term)) as at
    from user_text, input where conversation_id <> current_id
)
select conversation_id, id, substr(text, max(1, at - 60), 200) as excerpt
  from hits where at > 0 order by id desc limit 25;
SQL
```

Read the assistant replies around the hit in that conversation, ordered by entry ID. Read a
specific hit by entry ID:

```bash
sqlite3 -readonly "$DB" 'select record from entries where id = 123' |
  jq '.model[]? | {role, content}'
```

If the narrow search misses, try another phrase or broaden it to assistant text, delegates, or
tool output as needed. Say what you found and what remains unknown; Git can show what changed
without showing why.

## List prior conversations and delegates

For recent top-level conversations, newest created first (replace `42` with the current top-level ID):

```sql
select id from conversations
 where owner_conversation_id is null and id <> 42 order by id desc limit 25;
```

For delegates of conversation `42`:

```sql
select id from conversations where owner_conversation_id = 42 order by id;
```

## Read a fork's transcript

Replace `42` with the fork's conversation ID to list its stored entries from oldest to newest,
including inherited history:

```bash
sqlite3 -readonly "$DB" -cmd '.param set :id 42' <<'SQL'
with recursive chain(conversation, upper) as (
  select :id, 9223372036854775807
  union all
  select c.record ->> '$.parent.conversationId',
         min(chain.upper, c.record ->> '$.parent.at')
    from chain join conversations c on c.id = chain.conversation
   where c.record -> '$.parent' is not null
)
select e.id, e.conversation_id, e.record ->> 'kind' as kind
  from chain join entries e on e.conversation_id = chain.conversation and e.id <= chain.upper
 order by e.id;
SQL
```
