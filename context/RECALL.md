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

Stored history is not the exact context sent to the model. Read the conversation, not the
execution trace. Select only user and assistant text. Skip thinking, tool calls, tool results,
system prompts and compaction summaries. Retrieve specific tool calls or results only when you
need evidence the conversation itself doesn't contain.

## Find this conversation's owner

Replace `42` with the conversation ID in your `<recall>` prompt section:

```sql
select owner_conversation_id from conversations where id = 42;
```

The owner delegated the task. Top-level conversations have no owner.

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

If the search misses, try another phrase or broaden it to assistant text or delegates. A delegate's
report is assistant text in its own conversation.

## Read a conversation

Start at a matching entry. Replace `42` with the conversation ID and `123` with the entry ID:

```sql
select e.id, m.value ->> 'role' as role,
       case when b.type = 'text' then b.value
            when b.value ->> 'type' = 'text' then b.value ->> 'text' end as text
  from entries e
  join json_each(e.record, '$.model') m
  join json_each(m.value, '$.content') b
 where e.conversation_id = 42 and e.id >= 123
   and e.record ->> 'kind' in ('pi.user', 'pi.assistant')
   and text is not null
 order by e.id limit 5;
```

For a single entry, use `e.id = 123` instead of `e.id >= 123`.
